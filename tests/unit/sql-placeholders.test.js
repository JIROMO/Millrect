"use strict";

// D1 の SQL に値を埋め込んでいないかの検査。
// SQL は prepare("... WHERE id = ?").bind(値) で書く。prepare( に渡す文字列に ${...} や
// 文字列連結（+）があれば失敗させる（SQL インジェクション防止）。
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..", "worker", "src");

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return /\.(ts|js|mjs)$/.test(e.name) ? [p] : [];
  });
}

// prepare( の直後から対応する閉じ括弧までを取り出す（文字列内の括弧は無視）
function prepareArgs(src) {
  const out = [];
  const re = /\.prepare\s*\(/g;
  let m;
  while ((m = re.exec(src))) {
    let i = re.lastIndex;
    let depth = 1;
    let quote = null;
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
      i++;
    }
    const line = src.slice(0, m.index).split("\n").length;
    out.push({ line, arg: src.slice(re.lastIndex, i - 1) });
  }
  return out;
}

test("worker の SQL は値をプレースホルダで渡す（${} や + で埋め込まない）", () => {
  const bad = [];
  let count = 0;
  for (const file of walk(ROOT)) {
    for (const { line, arg } of prepareArgs(fs.readFileSync(file, "utf8"))) {
      count++;
      const trimmed = arg.trim().replace(/,$/, "").trim();
      const literal = /^(`[^`]*`|"[^"]*"|'[^']*')$/s.test(trimmed);
      if (!literal || /\$\{/.test(trimmed)) {
        bad.push(`${path.relative(ROOT, file)}:${line}  ${trimmed.slice(0, 80)}`);
      }
    }
  }
  assert.ok(count > 0, "prepare( が1件も見つからない（検査対象のパスを確認）");
  assert.deepStrictEqual(bad, [], "SQL に値が埋め込まれている箇所:\n" + bad.join("\n"));
});
