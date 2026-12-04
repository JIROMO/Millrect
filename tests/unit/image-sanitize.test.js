"use strict";

// 同期前の画像検査（app/js/image-sanitize.js）。サーバー側 worker/src/account/images.ts と同じ条件。
const test = require("node:test");
const assert = require("node:assert/strict");
const { isImageDataUrlSyncSafe, _imgSniff, IMAGE_LIMITS } = require("../../app/js/image-sanitize.js");

// 1x1 PNG / 2x3 PNG を作る（IHDR の幅・高さだけ書き換える）
const PNG_1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const pngBytes = () => Buffer.from(PNG_1x1, "base64");
const toUrl = (mime, buf) => `data:${mime};base64,${Buffer.from(buf).toString("base64")}`;

test("valid PNG passes", () => {
  assert.equal(isImageDataUrlSyncSafe(toUrl("image/png", pngBytes())), true);
});

test("PNG with data appended after IEND is rejected (polyglot)", () => {
  const buf = Buffer.concat([pngBytes(), Buffer.from("<script>alert(1)</script>")]);
  assert.equal(isImageDataUrlSyncSafe(toUrl("image/png", buf)), false);
});

test("SVG is never sync-safe, even when labelled as PNG", () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.equal(isImageDataUrlSyncSafe(toUrl("image/svg+xml", svg)), false);
  assert.equal(isImageDataUrlSyncSafe(toUrl("image/png", svg)), false);
  assert.equal(_imgSniff(new Uint8Array(svg)), "image/svg+xml");
});

test("declared type must match the bytes", () => {
  assert.equal(isImageDataUrlSyncSafe(toUrl("image/jpeg", pngBytes())), false);
});

test("images over the edge limit are rejected", () => {
  const buf = pngBytes();
  buf.writeUInt32BE(IMAGE_LIMITS.maxEdge + 1, 16); // width
  assert.equal(isImageDataUrlSyncSafe(toUrl("image/png", buf)), false);
  buf.writeUInt32BE(IMAGE_LIMITS.maxEdge, 16);
  assert.equal(isImageDataUrlSyncSafe(toUrl("image/png", buf)), true);
});

test("sniffing ignores the declared type", () => {
  assert.equal(_imgSniff(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(_imgSniff(new Uint8Array(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))), "image/webp");
  assert.equal(_imgSniff(new Uint8Array(Buffer.from("hello world"))), null);
});
