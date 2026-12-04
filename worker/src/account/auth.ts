// 任意ログイン: メールの 6 桁コード（パスワードレス）とパスキー（WebAuthn）。
// ログインしなくてもアプリは全機能使える。ログインすると端末間でプロジェクトが同期される。
//
//   POST /api/auth/email/start        { email, locale? }       → コード送信
//   POST /api/auth/email/verify       { email, code }          → ログイン（初回は会員登録）
//   POST /api/auth/passkey/login/options                       → { challengeId, options }
//   POST /api/auth/passkey/login/verify  { challengeId, response }
//   GET  /api/auth/me                                          → { user, passkeys } / 401
//   POST /api/auth/logout
//   POST /api/account/passkeys/options                         → 登録 options（要ログイン）
//   POST /api/account/passkeys/verify   { challengeId, response, name? }
//   DELETE /api/account/passkeys/:id
//   POST /api/account/email/start     { email, locale? }       → 新アドレスへ確認コード
//   POST /api/account/email/verify    { email, code }
//   GET  /api/account/export                                   → 全プロジェクトの JSON
//   POST /api/account/delete          { email }                → 退会（全データ削除）

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie } from "hono/cookie";
import { createSession, loadSession, requireUser } from "./session.js";
import { deleteAllUserProjects, getUsage, listUserProjectsForExport } from "./sync.js";
import { planLimits } from "./plans.js";
import {
  type AppEnv,
  type Env,
  type User,
  SESSION_COOKIE,
  SESSION_DAYS,
  clientIp,
  fail,
  fromBase64Url,
  isoAfter,
  logError,
  normalizeEmail,
  nowIso,
  ok,
  randomCode,
  randomId,
  readJsonObject,
  safeEqual,
  sameOrigin,
  sha256,
  toBase64Url,
  userAgent,
} from "./util.js";

const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;
const CODES_PER_EMAIL_15MIN = 5;
const CODES_PER_IP_HOUR = 20;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

// ── メール ─────────────────────────────────────────────────────────────

type Locale = "ja" | "en";
function readLocale(body: Record<string, unknown>): Locale {
  return body.locale === "en" ? "en" : "ja";
}

async function sendMail(env: Env, to: string, subject: string, text: string): Promise<void> {
  await env.EMAIL.send({
    to,
    from: { email: "noreply@millrect.com", name: "Millrect" },
    subject,
    text,
  });
}

function codeMail(locale: Locale, code: string, purpose: "login" | "change_email") {
  if (locale === "en") {
    const what = purpose === "login" ? "sign in to Millrect" : "confirm your new email address";
    return {
      subject: `Millrect code: ${code}`,
      text: `Enter this code to ${what}:\n\n    ${code}\n\nIt expires in 10 minutes. If you didn't request it, you can ignore this email.\n\nMillrect — https://millrect.com`,
    };
  }
  const what = purpose === "login" ? "Millrect へのログイン" : "新しいメールアドレスの確認";
  return {
    subject: `Millrect 確認コード: ${code}`,
    text: `${what}に、次のコードを入力してください。\n\n    ${code}\n\n有効期限は 10 分です。心当たりがない場合は、このメールを無視してください。\n\nMillrect — https://millrect.com`,
  };
}

// コードを発行して送る。送り過ぎは 429
async function issueCode(
  c: Context<AppEnv>,
  email: string,
  purpose: "login" | "change_email",
  userId: string | null,
  locale: Locale,
) {
  const db = c.env.ACCOUNTS_DB;
  const ip = clientIp(c);
  const since15 = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const sinceHour = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const counts = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM email_codes WHERE email = ? AND created_at > ?) AS by_email,
         (SELECT COUNT(*) FROM email_codes WHERE ip_address = ? AND created_at > ?) AS by_ip`,
    )
    .bind(email, since15, ip, sinceHour)
    .first<{ by_email: number; by_ip: number }>();
  if ((counts?.by_email ?? 0) >= CODES_PER_EMAIL_15MIN || (counts?.by_ip ?? 0) >= CODES_PER_IP_HOUR) {
    return fail(c, 429, "Too many codes requested. Please wait a few minutes.");
  }

  const id = randomId();
  const code = randomCode();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO email_codes (id, email, purpose, user_id, code_hash, ip_address, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, email, purpose, userId, await sha256(`${id}:${code}`), ip, now, isoAfter(CODE_TTL_MS))
    .run();

  const mail = codeMail(locale, code, purpose);
  try {
    await sendMail(c.env, email, mail.subject, mail.text);
  } catch (error) {
    logError("auth_code_send_failed", error);
    return fail(c, 500, "Could not send the email");
  }
  return ok(c);
}

// 最新の未使用コードと照合する。成功したら使用済みにする
async function consumeCode(
  env: Env,
  email: string,
  purpose: "login" | "change_email",
  code: string,
  userId: string | null,
): Promise<"ok" | "invalid" | "expired" | "locked"> {
  const db = env.ACCOUNTS_DB;
  const row = await db
    .prepare(
      `SELECT id, code_hash, attempts, expires_at, user_id FROM email_codes
        WHERE email = ? AND purpose = ? AND used_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(email, purpose)
    .first<{ id: string; code_hash: string; attempts: number; expires_at: string; user_id: string | null }>();
  if (!row) return "invalid";
  if (row.expires_at < nowIso()) return "expired";
  if (row.attempts >= CODE_MAX_ATTEMPTS) return "locked";
  if (purpose === "change_email" && row.user_id !== userId) return "invalid";
  const match = safeEqual(await sha256(`${row.id}:${code}`), row.code_hash);
  if (!match) {
    await db.prepare(`UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?`).bind(row.id).run();
    return row.attempts + 1 >= CODE_MAX_ATTEMPTS ? "locked" : "invalid";
  }
  // 同時に 2 回使われないよう、未使用のときだけ確定する
  const res = await db
    .prepare(`UPDATE email_codes SET used_at = ? WHERE id = ? AND used_at IS NULL`)
    .bind(nowIso(), row.id)
    .run();
  return res.meta.changes === 1 ? "ok" : "invalid";
}

function readCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.replace(/\D/g, "");
  return code.length === 6 ? code : null;
}

function codeFailure(c: Context, result: "invalid" | "expired" | "locked") {
  const message = {
    invalid: "The code is incorrect.",
    expired: "The code has expired. Please request a new one.",
    locked: "Too many attempts. Please request a new code.",
  }[result];
  return fail(c, 400, message, { reason: result });
}

// ── WebAuthn ──────────────────────────────────────────────────────────

function rp(c: Context) {
  const url = new URL(c.req.url);
  return { rpID: url.hostname, origin: url.origin };
}

async function saveChallenge(
  env: Env,
  challenge: string,
  purpose: "register" | "login",
  userId: string | null,
): Promise<string> {
  const id = randomId();
  await env.ACCOUNTS_DB.prepare(
    `INSERT INTO webauthn_challenges (id, challenge, purpose, user_id, expires_at) VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(id, challenge, purpose, userId, isoAfter(CHALLENGE_TTL_MS))
    .run();
  return id;
}

// 1 回きり: 取り出したら消す
async function takeChallenge(
  env: Env,
  id: unknown,
  purpose: "register" | "login",
): Promise<{ challenge: string; user_id: string | null } | null> {
  if (typeof id !== "string" || id.length > 64) return null;
  const row = await env.ACCOUNTS_DB.prepare(
    `DELETE FROM webauthn_challenges WHERE id = ? AND purpose = ? RETURNING challenge, user_id, expires_at`,
  )
    .bind(id, purpose)
    .first<{ challenge: string; user_id: string | null; expires_at: string }>();
  if (!row || row.expires_at < nowIso()) return null;
  return row;
}

function guessPasskeyName(ua: string): string {
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows";
  return "Passkey";
}

async function listPasskeys(env: Env, userId: string) {
  const { results } = await env.ACCOUNTS_DB.prepare(
    `SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at`,
  )
    .bind(userId)
    .all<{ id: string; name: string; created_at: string; last_used_at: string | null }>();
  return results;
}

// ── ルート ─────────────────────────────────────────────────────────────

export const authApp = new Hono<AppEnv>();

// 未ログインでも叩ける状態変更系（ログイン開始など）も同一オリジンのみ
authApp.use("/auth/*", async (c, next) => {
  if (c.req.method !== "GET" && !sameOrigin(c)) return fail(c, 403, "Invalid origin");
  await next();
});

authApp.post("/auth/email/start", async (c) => {
  const body = await readJsonObject(c);
  const email = normalizeEmail(body?.email);
  if (!body || !email) return fail(c, 400, "Invalid email address");
  return issueCode(c, email, "login", null, readLocale(body));
});

authApp.post("/auth/email/verify", async (c) => {
  const body = await readJsonObject(c);
  const email = normalizeEmail(body?.email);
  const code = readCode(body?.code);
  if (!email || !code) return fail(c, 400, "Invalid request");
  const result = await consumeCode(c.env, email, "login", code, null);
  if (result !== "ok") return codeFailure(c, result);

  const db = c.env.ACCOUNTS_DB;
  const now = nowIso();
  // 初回ログイン = 会員登録
  await db
    .prepare(
      `INSERT INTO users (id, email, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (email) DO NOTHING`,
    )
    .bind(randomId(), email, now, now)
    .run();
  const user = await db
    .prepare(`SELECT id, email, plan, created_at FROM users WHERE email = ?`)
    .bind(email)
    .first<User>();
  if (!user) return fail(c, 500, "Could not create the account");
  await createSession(c, user.id);
  const passkeys = await listPasskeys(c.env, user.id);
  return ok(c, { user, passkeys, isNew: user.created_at === now });
});

authApp.post("/auth/passkey/login/options", async (c) => {
  const { rpID } = rp(c);
  const options = await generateAuthenticationOptions({ rpID, userVerification: "preferred" });
  const challengeId = await saveChallenge(c.env, options.challenge, "login", null);
  return ok(c, { challengeId, options });
});

authApp.post("/auth/passkey/login/verify", async (c) => {
  const body = await readJsonObject(c);
  const response = body?.response as { id?: unknown } | undefined;
  if (!body || !response || typeof response.id !== "string") return fail(c, 400, "Invalid request");
  const challenge = await takeChallenge(c.env, body.challengeId, "login");
  if (!challenge) return fail(c, 400, "The sign-in request expired. Please try again.");

  const db = c.env.ACCOUNTS_DB;
  const key = await db
    .prepare(`SELECT id, user_id, public_key, counter, transports FROM passkeys WHERE id = ?`)
    .bind(response.id)
    .first<{ id: string; user_id: string; public_key: string; counter: number; transports: string | null }>();
  if (!key) return fail(c, 400, "This passkey is not registered. Sign in with an email code instead.");

  const { rpID, origin } = rp(c);
  let verified = false;
  let newCounter = key.counter;
  try {
    const result = await verifyAuthenticationResponse({
      response: response as never,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: false,
      credential: {
        id: key.id,
        publicKey: fromBase64Url(key.public_key),
        counter: key.counter,
        transports: key.transports ? JSON.parse(key.transports) : undefined,
      },
    });
    verified = result.verified;
    newCounter = result.authenticationInfo.newCounter;
  } catch (error) {
    logError("passkey_login_verify_failed", error);
  }
  if (!verified) return fail(c, 400, "Could not verify the passkey");

  await db
    .prepare(`UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?`)
    .bind(newCounter, nowIso(), key.id)
    .run();
  await createSession(c, key.user_id);
  const user = await db
    .prepare(`SELECT id, email, plan, created_at FROM users WHERE id = ?`)
    .bind(key.user_id)
    .first<User>();
  return ok(c, { user, passkeys: await listPasskeys(c.env, key.user_id) });
});

authApp.get("/auth/me", async (c) => {
  const session = await loadSession(c);
  // 未ログインは正常系（コンソールに 401 を出さない）
  if (!session) return ok(c, { user: null });
  return ok(c, {
    user: session.user,
    passkeys: await listPasskeys(c.env, session.user.id),
    usage: await getUsage(c.env, session.user.id, planLimits(session.user.plan)),
  });
});

authApp.post("/auth/logout", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token && token.length <= 128) {
    await c.env.ACCOUNTS_DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`)
      .bind(await sha256(token))
      .run();
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return ok(c);
});

// ── 会員（要ログイン） ──────────────────────────────────────────────────

authApp.use("/account/*", requireUser);

authApp.post("/account/passkeys/options", async (c) => {
  const user = c.get("user");
  const existing = await c.env.ACCOUNTS_DB.prepare(`SELECT id, transports FROM passkeys WHERE user_id = ?`)
    .bind(user.id)
    .all<{ id: string; transports: string | null }>();
  if (existing.results.length >= MAX_PASSKEYS) return fail(c, 400, "Too many passkeys");
  const { rpID } = rp(c);
  const options = await generateRegistrationOptions({
    rpName: "Millrect",
    rpID,
    userName: user.email,
    userID: new Uint8Array(new TextEncoder().encode(user.id)),
    attestationType: "none",
    excludeCredentials: existing.results.map((k) => ({
      id: k.id,
      transports: k.transports ? JSON.parse(k.transports) : undefined,
    })),
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });
  const challengeId = await saveChallenge(c.env, options.challenge, "register", user.id);
  return ok(c, { challengeId, options });
});

authApp.post("/account/passkeys/verify", async (c) => {
  const user = c.get("user");
  const body = await readJsonObject(c);
  if (!body?.response) return fail(c, 400, "Invalid request");
  const challenge = await takeChallenge(c.env, body.challengeId, "register");
  if (!challenge || challenge.user_id !== user.id) {
    return fail(c, 400, "The registration request expired. Please try again.");
  }
  const { rpID, origin } = rp(c);
  let info;
  try {
    const result = await verifyRegistrationResponse({
      response: body.response as never,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: false,
    });
    if (result.verified) info = result.registrationInfo;
  } catch (error) {
    logError("passkey_register_verify_failed", error);
  }
  if (!info) return fail(c, 400, "Could not verify the passkey");

  const name =
    typeof body.name === "string" && body.name.trim()
      ? body.name.trim().slice(0, 60)
      : guessPasskeyName(c.req.header("user-agent") || "");
  await c.env.ACCOUNTS_DB.prepare(
    `INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
  )
    .bind(
      info.credential.id,
      user.id,
      toBase64Url(info.credential.publicKey),
      info.credential.counter,
      info.credential.transports ? JSON.stringify(info.credential.transports) : null,
      name,
      nowIso(),
    )
    .run();
  return ok(c, { passkeys: await listPasskeys(c.env, user.id) });
});

authApp.delete("/account/passkeys/:id", async (c) => {
  const user = c.get("user");
  await c.env.ACCOUNTS_DB.prepare(`DELETE FROM passkeys WHERE id = ? AND user_id = ?`)
    .bind(c.req.param("id"), user.id)
    .run();
  return ok(c, { passkeys: await listPasskeys(c.env, user.id) });
});

authApp.post("/account/email/start", async (c) => {
  const user = c.get("user");
  const body = await readJsonObject(c);
  const email = normalizeEmail(body?.email);
  if (!body || !email) return fail(c, 400, "Invalid email address");
  if (email === user.email) return fail(c, 400, "This is already your email address");
  const taken = await c.env.ACCOUNTS_DB.prepare(`SELECT 1 FROM users WHERE email = ?`).bind(email).first();
  if (taken) return fail(c, 409, "This email address is already in use");
  return issueCode(c, email, "change_email", user.id, readLocale(body));
});

authApp.post("/account/email/verify", async (c) => {
  const user = c.get("user");
  const body = await readJsonObject(c);
  const email = normalizeEmail(body?.email);
  const code = readCode(body?.code);
  if (!body || !email || !code) return fail(c, 400, "Invalid request");
  const result = await consumeCode(c.env, email, "change_email", code, user.id);
  if (result !== "ok") return codeFailure(c, result);
  try {
    await c.env.ACCOUNTS_DB.prepare(`UPDATE users SET email = ?, updated_at = ? WHERE id = ?`)
      .bind(email, nowIso(), user.id)
      .run();
  } catch {
    return fail(c, 409, "This email address is already in use");
  }
  // 乗っ取り時に気付けるよう、旧アドレスへも知らせる
  const locale = readLocale(body);
  const notice =
    locale === "en"
      ? { subject: "Your Millrect email address was changed", text: `The email address for your Millrect account was changed to ${email}.\nIf you didn't do this, please contact us from Menu → Feedback in the app (https://millrect.com/app/).` }
      : { subject: "Millrect のメールアドレスが変更されました", text: `Millrect アカウントのメールアドレスが ${email} に変更されました。\n心当たりがない場合は、アプリのメニュー →「フィードバック」からご連絡ください（https://millrect.com/app/）。` };
  c.executionCtx.waitUntil(
    sendMail(c.env, user.email, notice.subject, notice.text).catch((e) => logError("email_change_notice_failed", e)),
  );
  return ok(c, { user: { ...user, email } });
});

authApp.get("/account/export", async (c) => {
  const user = c.get("user");
  const projects = await listUserProjectsForExport(c.env, user.id);
  const body = JSON.stringify(
    {
      format: "millrect-account-export",
      version: 1,
      exportedAt: nowIso(),
      account: { email: user.email, createdAt: user.created_at },
      projects,
    },
    null,
    2,
  );
  const date = nowIso().slice(0, 10);
  return new Response(body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="millrect-export-${date}.json"`,
      "cache-control": "no-store",
    },
  });
});

authApp.post("/account/delete", async (c) => {
  const user = c.get("user");
  const body = await readJsonObject(c);
  // 誤操作防止: 自分のメールアドレスを入力させる
  if (normalizeEmail(body?.email) !== user.email) {
    return fail(c, 400, "Type your email address to confirm");
  }
  try {
    await deleteAllUserProjects(c.env, user.id);
    const db = c.env.ACCOUNTS_DB;
    await db.batch([
      db.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(user.id),
      db.prepare(`DELETE FROM passkeys WHERE user_id = ?`).bind(user.id),
      db.prepare(`DELETE FROM projects WHERE user_id = ?`).bind(user.id),
      db.prepare(`DELETE FROM webauthn_challenges WHERE user_id = ?`).bind(user.id),
      db.prepare(`DELETE FROM email_codes WHERE user_id = ? OR email = ?`).bind(user.id, user.email),
      db.prepare(`DELETE FROM users WHERE id = ?`).bind(user.id),
    ]);
  } catch (error) {
    logError("account_delete_failed", error);
    return fail(c, 500, "Could not delete the account");
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return ok(c);
});

// 期限切れのコード・challenge・セッションを掃除する（cron から）
export async function cleanupAuth(env: Env): Promise<void> {
  const now = nowIso();
  const dayAgo = new Date(Date.now() - DAY_MS).toISOString();
  const db = env.ACCOUNTS_DB;
  await db.batch([
    db.prepare(`DELETE FROM email_codes WHERE created_at < ?`).bind(dayAgo),
    db.prepare(`DELETE FROM webauthn_challenges WHERE expires_at < ?`).bind(now),
    db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now),
  ]);
}
