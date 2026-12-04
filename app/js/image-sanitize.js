"use strict";

// 取り込む画像（参照画像・画像配置）を安全な形に作り直す。
//   1. 拡張子や MIME 宣言は信用せず、先頭バイト（マジックナンバー）で中身を判定する
//   2. ブラウザでデコードできた画素だけをキャンバスに描き直して再エンコードする
//      → EXIF（位置情報など）・埋め込みスクリプト・末尾に連結された別データは全て落ちる
//      → SVG もラスター化する（SVG はスクリプトを含められるため、そのまま保存しない）
//   3. 長辺を IMAGE_LIMITS.maxEdge 以下に縮小し、容量が maxBytes を超えるなら品質→寸法の順に下げる
// サーバー（worker/src/account/images.ts）も同期時に同じ条件を検査する。

const IMAGE_LIMITS = {
  maxEdge: 2560,
  maxBytes: 2 * 1024 * 1024,
  maxInputBytes: 40 * 1024 * 1024,
  quality: 0.82,
};

function _imgSniff(bytes) {
  const b = bytes;
  const s = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
  if (b.length >= 8 && b[0] === 0x89 && s(1, 3) === "PNG") return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && s(0, 4) === "RIFF" && s(8, 4) === "WEBP") return "image/webp";
  if (b.length >= 6 && (s(0, 6) === "GIF87a" || s(0, 6) === "GIF89a")) return "image/gif";
  if (b.length >= 2 && s(0, 2) === "BM") return "image/bmp";
  if (b.length >= 12 && s(4, 4) === "ftyp" && /^(avif|avis|heic|heix|mif1|msf1)$/.test(s(8, 4))) {
    return "image/heif";
  }
  // SVG: 先頭の空白・BOM・XML 宣言・コメントを飛ばして <svg があるか
  const head = new TextDecoder().decode(b.subarray(0, 2048)).replace(/^﻿/, "");
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(head)) {
    return "image/svg+xml";
  }
  return null;
}

function _dataUrlToBytes(dataUrl) {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("invalid data URL");
  const header = dataUrl.slice(0, comma);
  const body = dataUrl.slice(comma + 1);
  if (/;base64/i.test(header)) {
    const bin = atob(body);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new TextEncoder().encode(decodeURIComponent(body));
}

function _bytesOfDataUrl(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const body = dataUrl.slice(comma + 1);
  const pad = body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0;
  return Math.floor((body.length * 3) / 4) - pad;
}

function _loadImageElement(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("image decode failed"));
    };
    img.src = url;
  });
}

function _hasAlpha(ctx, w, h) {
  // 縮小コピーで透明画素の有無だけを見る（大きな画像でも軽く済ませる）
  const sw = Math.min(w, 256);
  const sh = Math.min(h, 256);
  const c = document.createElement("canvas");
  c.width = sw;
  c.height = sh;
  const cx = c.getContext("2d");
  cx.drawImage(ctx.canvas, 0, 0, sw, sh);
  const data = cx.getImageData(0, 0, sw, sh).data;
  for (let i = 3; i < data.length; i += 4) if (data[i] < 250) return true;
  return false;
}

function _encode(canvas, alpha, quality) {
  let url = canvas.toDataURL("image/webp", quality);
  if (url.startsWith("data:image/webp")) return url;
  // WebP を書き出せないブラウザ（古い Safari など）
  return alpha ? canvas.toDataURL("image/png") : canvas.toDataURL("image/jpeg", quality);
}

// Blob / File を受け取り、安全に作り直した画像を返す
//   → { dataUrl, mime, naturalWidth, naturalHeight, originalBytes, storageBytes, compressed: true }
async function sanitizeImageBlob(blob, limits = IMAGE_LIMITS) {
  if (!blob || !blob.size) throw new Error(t("image.sanitize.empty"));
  if (blob.size > limits.maxInputBytes) throw new Error(t("image.sanitize.tooLarge"));
  const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
  const mime = _imgSniff(head);
  if (!mime) throw new Error(t("image.sanitize.unsupported"));

  // 宣言 MIME ではなく判定結果で読み直す（SVG を image/png と偽った場合なども正しく扱う）
  const typed = new Blob([blob], { type: mime });
  let source;
  if (mime !== "image/svg+xml" && typeof createImageBitmap === "function") {
    try {
      source = await createImageBitmap(typed, { imageOrientation: "from-image" });
    } catch (_) {
      source = null;
    }
  }
  if (!source) source = await _loadImageElement(typed);
  const w0 = source.naturalWidth || source.width;
  const h0 = source.naturalHeight || source.height;
  if (!w0 || !h0) throw new Error(t("image.sanitize.unsupported"));

  let scale = Math.min(1, limits.maxEdge / Math.max(w0, h0));
  let quality = limits.quality;
  let alpha = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w0 * scale));
    canvas.height = Math.max(1, Math.round(h0 * scale));
    const ctx = canvas.getContext("2d", { alpha: true });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    if (alpha === null) alpha = _hasAlpha(ctx, canvas.width, canvas.height);
    const dataUrl = _encode(canvas, alpha, quality);
    const bytes = _bytesOfDataUrl(dataUrl);
    if (bytes <= limits.maxBytes) {
      source.close?.();
      return {
        dataUrl,
        mime: dataUrl.slice(5, dataUrl.indexOf(";")),
        naturalWidth: canvas.width,
        naturalHeight: canvas.height,
        originalBytes: blob.size,
        storageBytes: bytes,
        compressed: true,
      };
    }
    // まず品質を下げ、それでも大きければ寸法を縮める
    if (quality > 0.6) quality -= 0.1;
    else scale *= 0.8;
  }
  source.close?.();
  throw new Error(t("image.sanitize.tooLarge"));
}

async function sanitizeImageDataUrl(dataUrl, limits = IMAGE_LIMITS) {
  const bytes = _dataUrlToBytes(String(dataUrl || ""));
  return sanitizeImageBlob(new Blob([bytes]), limits);
}

// 同期に送ってよい形か（PNG/JPEG/WebP・容量・寸法）を、デコードせずにヘッダーだけで判定する。
// サーバーの検査（images.ts）と同じ条件。false なら sanitizeImageDataUrl で作り直す
function isImageDataUrlSyncSafe(dataUrl, limits = IMAGE_LIMITS) {
  const m = /^data:image\/(png|jpeg|webp);base64,/.exec(String(dataUrl || ""));
  if (!m) return false;
  if (_bytesOfDataUrl(dataUrl) > limits.maxBytes) return false;
  let b;
  try {
    b = _dataUrlToBytes(dataUrl);
  } catch (_) {
    return false;
  }
  const n = b.length;
  const u32be = (i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
  const u16be = (i) => (b[i] << 8) | b[i + 1];
  const u32le = (i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
  const s = (i, len) => String.fromCharCode(...b.subarray(i, i + len));
  let w = 0;
  let h = 0;
  if (m[1] === "png") {
    if (n < 33 || _imgSniff(b) !== "image/png" || s(12, 4) !== "IHDR" || s(n - 8, 4) !== "IEND") return false;
    w = u32be(16);
    h = u32be(20);
  } else if (m[1] === "jpeg") {
    if (_imgSniff(b) !== "image/jpeg" || b[n - 2] !== 0xff || b[n - 1] !== 0xd9) return false;
    let i = 2;
    while (i + 9 < n) {
      if (b[i] !== 0xff) return false;
      const mk = b[i + 1];
      if (mk === 0xff) {
        i += 1;
        continue;
      }
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) {
        h = u16be(i + 5);
        w = u16be(i + 7);
        break;
      }
      const len = u16be(i + 2);
      if (mk === 0xda || len < 2) return false;
      i += 2 + len;
    }
  } else {
    if (_imgSniff(b) !== "image/webp") return false;
    if (u32le(4) + 8 !== n && u32le(4) + 9 !== n) return false;
    const chunk = s(12, 4);
    if (chunk === "VP8 ") {
      w = (b[26] | (b[27] << 8)) & 0x3fff;
      h = (b[28] | (b[29] << 8)) & 0x3fff;
    } else if (chunk === "VP8L") {
      const v = u32le(21);
      w = (v & 0x3fff) + 1;
      h = ((v >> 14) & 0x3fff) + 1;
    } else if (chunk === "VP8X") {
      w = (b[24] | (b[25] << 8) | (b[26] << 16)) + 1;
      h = (b[27] | (b[28] << 8) | (b[29] << 16)) + 1;
    } else return false;
  }
  return w > 0 && h > 0 && Math.max(w, h) <= limits.maxEdge;
}

if (typeof module !== "undefined") {
  module.exports = { isImageDataUrlSyncSafe, IMAGE_LIMITS, _imgSniff };
}
