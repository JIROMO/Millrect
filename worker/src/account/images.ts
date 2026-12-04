// 同期で受け取るプロジェクト内の画像（参照画像・画像図形の data URL）の検査。
// 拡張子や MIME 宣言は信用せず、バイト列の先頭（マジックナンバー）と構造を読んで
// PNG / JPEG / WebP であることと、寸法・容量がプランの上限内であることを確かめる。
// SVG（スクリプトを含められる）や、末尾に別データを連結した多重形式ファイルは拒否する。
// クライアント側（app/js/image-sanitize.js）で再エンコード済みのため、正常な操作で弾かれることはない。

import type { PlanLimits } from "./plans.js";
import { fromBase64Url } from "./util.js";

export type ImageCheck = { ok: true; count: number } | { ok: false; reason: string };

type Kind = "png" | "jpeg" | "webp";
const DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

function u32be(b: Uint8Array, i: number) {
  return ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
}
function u16be(b: Uint8Array, i: number) {
  return (b[i] << 8) | b[i + 1];
}
function u24le(b: Uint8Array, i: number) {
  return b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
}
function u32le(b: Uint8Array, i: number) {
  return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
}
function ascii(b: Uint8Array, i: number, n: number) {
  return String.fromCharCode(...b.subarray(i, i + n));
}

// 寸法を返す。形式が壊れている・末尾に余計なデータがあるなら null
export function inspectImage(bytes: Uint8Array): { kind: Kind; width: number; height: number } | null {
  const n = bytes.length;
  // PNG: シグネチャ + 先頭 IHDR + 末尾 IEND
  if (n > 33 && u32be(bytes, 0) === 0x89504e47 && u32be(bytes, 4) === 0x0d0a1a0a) {
    if (ascii(bytes, 12, 4) !== "IHDR") return null;
    if (ascii(bytes, n - 8, 4) !== "IEND") return null;
    return { kind: "png", width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  // JPEG: SOI ... SOFn ... EOI（末尾）
  if (n > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    if (bytes[n - 2] !== 0xff || bytes[n - 1] !== 0xd9) return null;
    let i = 2;
    while (i + 9 < n) {
      if (bytes[i] !== 0xff) return null;
      const marker = bytes[i + 1];
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      const len = u16be(bytes, i + 2);
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return { kind: "jpeg", width: u16be(bytes, i + 7), height: u16be(bytes, i + 5) };
      if (marker === 0xda || len < 2) return null; // SOF より前に画像データ → 不正
      i += 2 + len;
    }
    return null;
  }
  // WebP: RIFF の宣言サイズがファイル長と一致すること
  if (n > 30 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    if (u32le(bytes, 4) + 8 !== n && u32le(bytes, 4) + 9 !== n) return null;
    const chunk = ascii(bytes, 12, 4);
    if (chunk === "VP8 ") {
      return { kind: "webp", width: (bytes[26] | (bytes[27] << 8)) & 0x3fff, height: (bytes[28] | (bytes[29] << 8)) & 0x3fff };
    }
    if (chunk === "VP8L") {
      const b = u32le(bytes, 21);
      return { kind: "webp", width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
      return { kind: "webp", width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
    }
    return null;
  }
  return null;
}

export function checkImageDataUrl(dataUrl: unknown, limits: PlanLimits): string | null {
  if (typeof dataUrl !== "string") return "image data is missing";
  // 1 枚の上限を base64 の長さで先に足切り（デコード前に巨大文字列を弾く）
  if (dataUrl.length > Math.ceil(limits.maxImageBytes * 1.37) + 64) return "image is too large";
  const m = DATA_URL_RE.exec(dataUrl);
  if (!m) return "unsupported image format (PNG, JPEG or WebP only)";
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(m[2].replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
  } catch {
    return "image data is corrupted";
  }
  if (bytes.length > limits.maxImageBytes) return "image is too large";
  const info = inspectImage(bytes);
  if (!info) return "image data is corrupted or contains extra data";
  if (info.kind !== m[1]) return "image content does not match its declared type";
  if (!info.width || !info.height) return "image has no size";
  if (Math.max(info.width, info.height) > limits.maxImageEdge) return "image dimensions are too large";
  return null;
}

// プロジェクト JSON 内のすべての画像を検査する
export function checkProjectImages(project: unknown, limits: PlanLimits): ImageCheck {
  const pages = (project as { pages?: unknown })?.pages;
  if (!Array.isArray(pages)) return { ok: true, count: 0 };
  let count = 0;
  const check = (dataUrl: unknown): string | null => {
    count += 1;
    if (count > limits.maxImagesPerProject) return "too many images in this project";
    return checkImageDataUrl(dataUrl, limits);
  };
  const walkShapes = (shapes: unknown): string | null => {
    if (!Array.isArray(shapes)) return null;
    for (const s of shapes) {
      if (!s || typeof s !== "object") continue;
      const shape = s as { type?: unknown; dataUrl?: unknown; children?: unknown };
      if (shape.type === "image" || shape.dataUrl !== undefined) {
        const err = check(shape.dataUrl);
        if (err) return err;
      }
      const err = walkShapes(shape.children);
      if (err) return err;
    }
    return null;
  };
  for (const p of pages) {
    const page = p as { referenceImage?: { dataUrl?: unknown } | null; layers?: { shapes?: unknown }[] };
    if (page?.referenceImage) {
      const err = check(page.referenceImage.dataUrl);
      if (err) return { ok: false, reason: err };
    }
    for (const layer of page?.layers ?? []) {
      const err = walkShapes(layer?.shapes);
      if (err) return { ok: false, reason: err };
    }
  }
  return { ok: true, count };
}
