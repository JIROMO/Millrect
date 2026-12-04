// 会員機能（任意ログイン・端末間同期）の共通ヘルパー。
import type { Context } from "hono";

export type Env = CloudflareBindings;
export type User = { id: string; email: string; plan: string; created_at: string };
export type AppEnv = { Bindings: Env; Variables: { user: User; sessionHash: string } };

export const SESSION_COOKIE = "mr_session";
export const SESSION_DAYS = 90;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function nowIso(): string {
  return new Date().toISOString();
}

export function isoAfter(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
}

export function randomId(bytes = 16): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return toBase64Url(buf);
}

// 6 桁の数字コード（剰余の偏りを避けるため棄却サンプリング）
export function randomCode(): string {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0xffffffff / 1_000_000) * 1_000_000;
  do crypto.getRandomValues(buf);
  while (buf[0] >= limit);
  return String(buf[0] % 1_000_000).padStart(6, "0");
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toBase64Url(new Uint8Array(digest));
}

// 長さが同じ文字列どうしを、早期 return せずに比較する
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function clientIp(c: Context): string {
  return (c.req.header("cf-connecting-ip") || "unknown").slice(0, 64);
}

export function userAgent(c: Context): string {
  return (c.req.header("user-agent") || "unknown").slice(0, 512);
}

// 状態を変えるリクエストは同一オリジンからのみ受け付ける（CSRF 対策）
export function sameOrigin(c: Context): boolean {
  return c.req.header("origin") === new URL(c.req.url).origin;
}

export async function readJsonObject(c: Context): Promise<Record<string, unknown> | null> {
  if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) return null;
  try {
    const body = await c.req.json<unknown>();
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function fail(c: Context, status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 500, error: string, extra: object = {}) {
  return c.json({ ok: false, error, ...extra }, status, { "cache-control": "no-store" });
}

export function ok(c: Context, body: object = {}) {
  return c.json({ ok: true, ...body }, 200, { "cache-control": "no-store" });
}

export function logError(event: string, error: unknown): void {
  console.error(
    JSON.stringify({ event, message: error instanceof Error ? error.message : String(error) }),
  );
}
