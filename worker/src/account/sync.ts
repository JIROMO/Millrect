// 端末間のプロジェクト同期（要ログイン）。
//   GET    /api/sync/projects            → { projects: [{ id, name, rev, updatedAt, size, deleted }], usage }
//   GET    /api/sync/projects/:id        → { project: { id, name, rev, updatedAt, data, thumbnail } }
//   PUT    /api/sync/projects/:id        { name, data, thumbnail, updatedAt, baseRev } → { rev, usage }
//   DELETE /api/sync/projects/:id?baseRev=n
//
// 楽観的ロック: baseRev がサーバーの rev と違えば 409（別端末が先に保存した）。
// 競合の解決（競合コピーを作る）はクライアント側で行う。
// 本体は R2 に版ごとのキー（u/{user}/p/{id}/{rev}.json）で書き、D1 の rev 更新が通ってから旧版を消す。
// D1 更新が競合で失敗したら書いた版を消すので、R2 と D1 が食い違わない。

import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { requireUser } from "./session.js";
import { checkProjectImages } from "./images.js";
import { type PlanLimits, planLimits } from "./plans.js";
import { type AppEnv, type Env, fail, logError, nowIso, ok, readJsonObject } from "./util.js";

const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_THUMBNAIL_CHARS = 400_000;
const MAX_NAME_LENGTH = 200;
// どのプランの上限よりも大きい物理的な上限（JSON 包装分の余裕込み）
const MAX_BODY_BYTES = 60 * 1024 * 1024;

type ProjectRow = {
  id: string;
  name: string;
  rev: number;
  updated_at: number;
  size: number;
  deleted: number;
};

function objectKey(userId: string, id: string, rev: number) {
  return `u/${userId}/p/${id}/${rev}.json`;
}

export async function getUsage(env: Env, userId: string, limits: PlanLimits) {
  const row = await env.ACCOUNTS_DB.prepare(
    `SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS projects
       FROM projects WHERE user_id = ? AND deleted = 0`,
  )
    .bind(userId)
    .first<{ bytes: number; projects: number }>();
  return {
    bytes: row?.bytes ?? 0,
    projects: row?.projects ?? 0,
    limits,
  };
}

function rowToJson(r: ProjectRow) {
  return { id: r.id, name: r.name, rev: r.rev, updatedAt: r.updated_at, size: r.size, deleted: !!r.deleted };
}

async function getRow(env: Env, userId: string, id: string) {
  return env.ACCOUNTS_DB.prepare(
    `SELECT id, name, rev, updated_at, size, deleted FROM projects WHERE user_id = ? AND id = ?`,
  )
    .bind(userId, id)
    .first<ProjectRow>();
}

export const syncApp = new Hono<AppEnv>();
syncApp.use("/sync/*", requireUser);

syncApp.get("/sync/projects", async (c) => {
  const user = c.get("user");
  const { results } = await c.env.ACCOUNTS_DB.prepare(
    `SELECT id, name, rev, updated_at, size, deleted FROM projects WHERE user_id = ? ORDER BY updated_at DESC`,
  )
    .bind(user.id)
    .all<ProjectRow>();
  return ok(c, {
    projects: results.map(rowToJson),
    usage: await getUsage(c.env, user.id, planLimits(user.plan)),
  });
});

syncApp.get("/sync/projects/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  if (!PROJECT_ID_RE.test(id)) return fail(c, 400, "Invalid project id");
  const row = await getRow(c.env, user.id, id);
  if (!row || row.deleted) return fail(c, 404, "Not found");
  const obj = await c.env.PROJECTS.get(objectKey(user.id, id, row.rev));
  if (!obj) return fail(c, 404, "Not found");
  const stored = await obj.json<{ data: string; thumbnail: string }>();
  return ok(c, { project: { ...rowToJson(row), data: stored.data, thumbnail: stored.thumbnail || "" } });
});

syncApp.put(
  "/sync/projects/:id",
  bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => fail(c, 413, "Project is too large", { reason: "project_too_large" }) }),
  async (c) => {
    const user = c.get("user");
    const limits = planLimits(user.plan);
    const id = c.req.param("id");
    if (!PROJECT_ID_RE.test(id)) return fail(c, 400, "Invalid project id");
    const body = await readJsonObject(c);
    if (!body) return fail(c, 400, "Invalid JSON");
    const { data, thumbnail, updatedAt, baseRev } = body;
    const name = typeof body.name === "string" ? body.name.slice(0, MAX_NAME_LENGTH) : "";
    if (
      typeof data !== "string" ||
      typeof updatedAt !== "number" ||
      !Number.isSafeInteger(updatedAt) ||
      typeof baseRev !== "number" ||
      !Number.isSafeInteger(baseRev) ||
      baseRev < 0
    ) {
      return fail(c, 400, "Invalid project");
    }
    const thumb =
      typeof thumbnail === "string" &&
      thumbnail.length <= MAX_THUMBNAIL_CHARS &&
      /^data:image\/(svg\+xml|png|webp|jpeg)[;,]/.test(thumbnail)
        ? thumbnail
        : "";

    const stored = JSON.stringify({ data, thumbnail: thumb });
    const size = new TextEncoder().encode(stored).length;
    if (size > limits.maxProjectBytes) {
      return fail(c, 413, "Project is too large", { reason: "project_too_large", limit: limits.maxProjectBytes });
    }

    let project: unknown;
    try {
      project = JSON.parse(data);
    } catch {
      return fail(c, 400, "Project data is not valid JSON");
    }
    if (!project || typeof project !== "object" || !Array.isArray((project as { pages?: unknown }).pages)) {
      return fail(c, 400, "Project data is not a Millrect project");
    }
    const images = checkProjectImages(project, limits);
    if (!images.ok) return fail(c, 400, `Rejected image: ${images.reason}`, { reason: "invalid_image", detail: images.reason });

    const db = c.env.ACCOUNTS_DB;
    const current = await getRow(c.env, user.id, id);
    const currentRev = current?.rev ?? 0;
    if (currentRev !== baseRev) {
      return fail(c, 409, "Conflict", { reason: "conflict", project: current ? rowToJson(current) : null });
    }

    // 容量・件数の上限（このプロジェクトの旧サイズは差し引いて計算）
    const usage = await getUsage(c.env, user.id, limits);
    const liveOld = current && !current.deleted ? current.size : 0;
    if (usage.bytes - liveOld + size > limits.storageBytes) {
      return fail(c, 413, "Storage limit reached", { reason: "storage_full", usage });
    }
    if ((!current || current.deleted) && usage.projects + 1 > limits.maxProjects) {
      return fail(c, 413, "Project limit reached", { reason: "project_limit", usage });
    }

    const rev = currentRev + 1;
    const key = objectKey(user.id, id, rev);
    await c.env.PROJECTS.put(key, stored, { httpMetadata: { contentType: "application/json" } });

    const now = nowIso();
    const res = current
      ? await db
          .prepare(
            `UPDATE projects SET name = ?, rev = ?, updated_at = ?, size = ?, deleted = 0, server_updated_at = ?
              WHERE user_id = ? AND id = ? AND rev = ?`,
          )
          .bind(name, rev, updatedAt, size, now, user.id, id, currentRev)
          .run()
      : await db
          .prepare(
            `INSERT INTO projects (user_id, id, name, rev, updated_at, size, deleted, server_updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?) ON CONFLICT (user_id, id) DO NOTHING`,
          )
          .bind(user.id, id, name, rev, updatedAt, size, now)
          .run();
    if (res.meta.changes !== 1) {
      // 同時に別端末が保存した
      await c.env.PROJECTS.delete(key);
      const latest = await getRow(c.env, user.id, id);
      return fail(c, 409, "Conflict", { reason: "conflict", project: latest ? rowToJson(latest) : null });
    }
    if (current) {
      c.executionCtx.waitUntil(
        c.env.PROJECTS.delete(objectKey(user.id, id, currentRev)).catch((e) => logError("sync_old_rev_delete_failed", e)),
      );
    }
    return ok(c, { rev, usage: await getUsage(c.env, user.id, limits) });
  },
);

syncApp.delete("/sync/projects/:id", async (c: Context<AppEnv>) => {
  const user = c.get("user");
  const id = c.req.param("id") ?? "";
  if (!PROJECT_ID_RE.test(id)) return fail(c, 400, "Invalid project id");
  const baseRev = Number(c.req.query("baseRev"));
  const current = await getRow(c.env, user.id, id);
  if (!current || current.deleted) return ok(c);
  if (current.rev !== baseRev) {
    return fail(c, 409, "Conflict", { reason: "conflict", project: rowToJson(current) });
  }
  // 削除も 1 つの版として rev を進める（他端末が「削除された」と分かるように行は残す）
  const res = await c.env.ACCOUNTS_DB.prepare(
    `UPDATE projects SET deleted = 1, size = 0, rev = rev + 1, server_updated_at = ?
      WHERE user_id = ? AND id = ? AND rev = ?`,
  )
    .bind(nowIso(), user.id, id, current.rev)
    .run();
  if (res.meta.changes !== 1) return fail(c, 409, "Conflict", { reason: "conflict" });
  c.executionCtx.waitUntil(
    c.env.PROJECTS.delete(objectKey(user.id, id, current.rev)).catch((e) => logError("sync_delete_failed", e)),
  );
  return ok(c, { rev: current.rev + 1 });
});

// ── 会員ページ用 ──────────────────────────────────────────────────────

export async function listUserProjectsForExport(env: Env, userId: string) {
  const { results } = await env.ACCOUNTS_DB.prepare(
    `SELECT id, name, rev, updated_at, size, deleted FROM projects WHERE user_id = ? AND deleted = 0 ORDER BY updated_at DESC`,
  )
    .bind(userId)
    .all<ProjectRow>();
  const out = [];
  for (const row of results) {
    const obj = await env.PROJECTS.get(objectKey(userId, row.id, row.rev));
    if (!obj) continue;
    const stored = await obj.json<{ data: string }>();
    let project: unknown = stored.data;
    try {
      project = JSON.parse(stored.data);
    } catch {
      /* 壊れていれば文字列のまま */
    }
    out.push({ id: row.id, name: row.name, updatedAt: new Date(row.updated_at).toISOString(), project });
  }
  return out;
}

export async function deleteAllUserProjects(env: Env, userId: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.PROJECTS.list({ prefix: `u/${userId}/`, cursor });
    if (page.objects.length) await env.PROJECTS.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
