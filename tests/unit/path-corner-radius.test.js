"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

function boot() {
  const c = vm.createContext({ console });
  const src = fs.readFileSync(path.join(__dirname, "../../app/js/commands.js"), "utf8");
  vm.runInContext(src.slice(src.indexOf("function _openRing("), src.indexOf("function shapeToPolygon(")), c);
  return c;
}

// vm の別 realm の配列は deepStrictEqual でプロトタイプが一致しないので JSON で揃える
const plain = (v) => JSON.parse(JSON.stringify(v));

function triangle(c) {
  return { id: "t", type: "path", contours: [[c.triangleRing(0, 0, 100, 80)]] };
}

test("triangleRing is a closed 3-vertex ring with apex at top center", () => {
  const c = boot();
  const ring = c.triangleRing(10, 20, 100, 80);
  assert.equal(ring.length, 4);
  assert.deepEqual(plain(ring[0]), [60, 20]);
  assert.deepEqual(plain(ring[0]), plain(ring[3]));
});

test("rounded triangle stays inside the sharp bbox and keeps the ring closed", () => {
  const c = boot();
  const s = triangle(c);
  c.setPathCornerRadius(s, 10);
  const ring = s.contours[0][0];
  assert.ok(ring.length > 20);
  assert.deepEqual(plain(ring[0]), plain(ring[ring.length - 1]));
  for (const [x, y] of ring) {
    assert.ok(x >= -1e-6 && x <= 100 + 1e-6 && y >= -1e-6 && y <= 80 + 1e-6);
  }
  // apex is cut off by the fillet
  assert.ok(Math.min(...ring.map((p) => p[1])) > 1);
  assert.equal(c.getPathCornerRadius(s), 10);
});

test("radius can be changed repeatedly and 0 restores the sharp shape", () => {
  const c = boot();
  const s = triangle(c);
  const sharp = JSON.parse(JSON.stringify(s.contours));
  c.setPathCornerRadius(s, 10);
  c.setPathCornerRadius(s, 4);
  assert.equal(c.getPathCornerRadius(s), 4);
  c.setPathCornerRadius(s, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(s.contours)), sharp);
  assert.equal(s.cornerSrc, undefined);
});

test("moved/resized rounded path keeps its sharp source; vertex edits bake it", () => {
  const c = boot();
  const s = triangle(c);
  c.setPathCornerRadius(s, 8);
  // translate + 2x horizontal scale, like move / resize handles do
  s.contours = s.contours.map((p) => p.map((r) => r.map(([x, y]) => [x * 2 + 50, y + 30])));
  const src = c.getPathCornerSource(s);
  assert.equal(src.radius, 8);
  const [ax, ay] = src.sharp[0][0][0];
  assert.ok(Math.abs(ax - 150) < 1e-6 && Math.abs(ay - 30) < 1e-6);
  // vertex edit → no longer derivable from the source
  s.contours[0][0][3] = [s.contours[0][0][3][0] + 40, s.contours[0][0][3][1]];
  assert.equal(c.getPathCornerRadius(s), 0);
});

test("radius larger than half an edge is clamped so corners never overlap", () => {
  const c = boot();
  const s = triangle(c);
  c.setPathCornerRadius(s, 1000);
  for (const [x, y] of s.contours[0][0]) {
    assert.ok(Number.isFinite(x) && Number.isFinite(y));
    assert.ok(x >= -1e-6 && x <= 100 + 1e-6 && y >= -1e-6 && y <= 80 + 1e-6);
  }
});
