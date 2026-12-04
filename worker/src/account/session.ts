// ログインセッション（HttpOnly Cookie。D1 にはトークンの SHA-256 だけを保存）
import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import {
  type AppEnv,
  type User,
  SESSION_COOKIE,
  SESSION_DAYS,
  fail,
  isoAfter,
  logError,
  nowIso,
  randomId,
  sameOrigin,
  sha256,
  userAgent,
} from "./util.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// ── セッション ───────────────────────────────────────────────────────────

export async function createSession(c: Context<AppEnv>, userId: string): Promise<void> {
  const token = randomId(32);
  const now = nowIso();
  await c.env.ACCOUNTS_DB.prepare(
    `INSERT INTO sessions (token_hash, user_id, user_agent, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(await sha256(token), userId, userAgent(c), now, isoAfter(SESSION_DAYS * DAY_MS), now)
    .run();
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  });
}

export async function loadSession(c: Context<AppEnv>): Promise<{ user: User; hash: string } | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token || token.length > 128) return null;
  const hash = await sha256(token);
  const row = await c.env.ACCOUNTS_DB.prepare(
    `SELECT u.id, u.email, u.plan, u.created_at, s.expires_at, s.last_seen_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`,
  )
    .bind(hash)
    .first<User & { expires_at: string; last_seen_at: string }>();
  if (!row || row.expires_at < nowIso()) return null;
  // 使われ続けているセッションは期限を延ばす（1 日に 1 回だけ書く）
  if (Date.parse(row.last_seen_at) < Date.now() - DAY_MS) {
    c.executionCtx.waitUntil(
      c.env.ACCOUNTS_DB.prepare(
        `UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?`,
      )
        .bind(nowIso(), isoAfter(SESSION_DAYS * DAY_MS), hash)
        .run()
        .catch((e) => logError("session_touch_failed", e)),
    );
  }
  return { user: { id: row.id, email: row.email, plan: row.plan, created_at: row.created_at }, hash };
}

// 要ログイン + 状態変更は同一オリジンのみ
export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && !sameOrigin(c)) {
    return fail(c, 403, "Invalid origin");
  }
  const session = await loadSession(c);
  if (!session) return fail(c, 401, "Not signed in");
  c.set("user", session.user);
  c.set("sessionHash", session.hash);
  await next();
};

