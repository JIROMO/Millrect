"use strict";

const ViewportCulling = globalThis.ViewportCulling;

// ── SVG helpers ──────────────────────────────────────────────
const NS = "http://www.w3.org/2000/svg";
function se(tag, attrs = {}) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

// ── 線の役割（line.role）→ 視覚スタイル ───────────────────────
// drawing / cut … 実形状（実線）。cut は通常その色で区別される
// annotation    … 注釈・引出線（短破線）。3D 非対象
// construction  … 作図補助線（一点鎖線・半透明）
function lineRoleStyle(role, sw) {
  switch (role) {
    case "annotation":
      return { dash: `${sw * 3} ${sw * 2}`, opacity: null };
    case "construction":
      return { dash: `${sw * 6} ${sw * 2} ${sw} ${sw * 2}`, opacity: "0.55" };
    case "cut":
    case "drawing":
    default:
      return { dash: null, opacity: null };
  }
}

// User-selectable line style → stroke-dasharray (scaled to the line weight so
// the dash rhythm stays proportional). Returns null for solid/unset.
function lineStyleDashArray(style, sw) {
  const w = sw || 0.5;
  switch (style) {
    case "dashed":
      return `${w * 6} ${w * 4}`;
    case "dotted":
      return `${w * 1.2} ${w * 2}`;
    case "dashdot":
      return `${w * 7} ${w * 3} ${w * 1.2} ${w * 3}`;
    case "solid":
    default:
      return null;
  }
}

// ── 矢印ヘッド ────────────────────────────────────────────────
// arrowStyle: "arrow" (塗りつぶし矢印) | "dot" (黒丸) | "slash" (斜線) | "open" (開き矢印)
function arrowHead(
  g,
  x,
  y,
  angle,
  size = 2.5,
  color = "#1a1a2e",
  arrowStyle = "dot",
) {
  switch (arrowStyle) {
    case "arrow": {
      // 塗りつぶし三角矢印
      const len = size * 2.2,
        w = size * 0.7;
      const cos = Math.cos(angle),
        sin = Math.sin(angle);
      const px = x + len * cos,
        py = y + len * sin;
      const lx = px - w * sin,
        ly = py + w * cos;
      const rx = px + w * sin,
        ry = py - w * cos;
      const poly = se("polygon", {
        points: `${x},${y} ${lx},${ly} ${rx},${ry}`,
        fill: color,
        stroke: "none",
        "pointer-events": "none",
      });
      g.appendChild(poly);
      break;
    }
    case "slash": {
      // 斜線（建築図面スタイル）
      const len = size * 0.9;
      const a = angle + Math.PI / 4;
      g.appendChild(
        se("line", {
          x1: x - len * Math.cos(a),
          y1: y - len * Math.sin(a),
          x2: x + len * Math.cos(a),
          y2: y + len * Math.sin(a),
          stroke: color,
          "stroke-width": 0.4,
          "pointer-events": "none",
        }),
      );
      break;
    }
    case "open": {
      // 開き矢印
      const len = size * 1.8,
        w = size * 0.65;
      const cos = Math.cos(angle),
        sin = Math.sin(angle);
      const px = x + len * cos,
        py = y + len * sin;
      const lx = px - w * sin,
        ly = py + w * cos;
      const rx = px + w * sin,
        ry = py - w * cos;
      g.appendChild(
        se("polyline", {
          points: `${lx},${ly} ${x},${y} ${rx},${ry}`,
          fill: "none",
          stroke: color,
          "stroke-width": 0.35,
          "pointer-events": "none",
        }),
      );
      break;
    }
    case "dot":
    default: {
      // 黒丸（JIS 狭小スタイル・デフォルト）
      const r = size * 0.38;
      g.appendChild(
        se("circle", {
          cx: x,
          cy: y,
          r,
          fill: color,
          stroke: "none",
          "pointer-events": "none",
        }),
      );
      break;
    }
  }
}

function rtp(v, scale) {
  return realToPaperDist(v, scale);
}

function addHitLine(g, x1, y1, x2, y2) {
  g.appendChild(
    se("line", {
      x1,
      y1,
      x2,
      y2,
      stroke: "transparent",
      // ズーム非依存の一定幅（画面px）にして、寸法線をどのズームでも掴めるようにする。
      "stroke-width": 10,
      "vector-effect": "non-scaling-stroke",
      "pointer-events": "stroke",
    }),
  );
}

// 寸法値ラベルの白背景サイズ算出用。文字数×固定文字幅の概算だと実際のグリフ幅と
// ずれて背景がぴったり覆いきれず、寸法線がラベルにかぶって見えることがあるため、
// canvas 2D の measureText で実際の描画幅を測る（DOM挿入不要で高速・reflow無し）。
let _dimLabelMeasureCtx = null;
function _measureDimLabelWidth(text, fontSizePx, fontFamily) {
  if (!_dimLabelMeasureCtx) {
    _dimLabelMeasureCtx = document.createElement("canvas").getContext("2d");
  }
  _dimLabelMeasureCtx.font = `${fontSizePx}px ${fontFamily}`;
  return _dimLabelMeasureCtx.measureText(String(text)).width;
}

// 角度 a を [a0, a1]（a0 から正方向へ a1 まで）の円弧範囲へ収める。範囲外なら近い端へ。
function _clampAngleToArc(a, a0, a1) {
  const TAU = Math.PI * 2;
  const norm = (v) => ((v % TAU) + TAU) % TAU;
  const span = norm(a1 - a0);
  const rel = norm(a - a0);
  if (rel <= span) return a;
  return rel - span < TAU - rel ? a1 : a0;
}

function renderDimensionSVG(dim, scale) {
  const g = se("g", {
    "data-id": dim.id,
    "data-type": "dimension",
    class: "dimension-group",
    "pointer-events": "all",
  });

  // ── スタイル設定（dim プロパティ優先、なければデフォルト） ────
  const stroke = dim.color || "#1a1a2e";
  const sw = dim.lineWidth || 0.25;
  const ts = dim.textSize || 3.0;
  const arrowStyle = dim.arrowStyle || "dot"; // "dot"|"arrow"|"slash"|"open"
  const over = 1.5,
    gap = 1.0;

  // ── 数値フォーマット ──────────────────────────────────────────
  // dim.value: 手動上書き値（未設定なら座標から自動計算）
  // dim.decimals: 小数点以下桁数（デフォルト 0）
  // dim.prefix: 数値の前に付くテキスト（例: "L="）
  // dim.suffix: 数値の後に付くテキスト（例: " mm"、デフォルト ""）
  function formatDimValue(rawVal) {
    const decimals = dim.decimals != null ? dim.decimals : 0;
    const numStr = Number(rawVal).toFixed(decimals);
    const prefix = dim.prefix || "";
    const diameter =
      dim.diameterSymbol === true && !/^[⌀Øφ]/.test(prefix) ? "⌀" : "";
    return `${diameter}${prefix}${numStr}${dim.suffix || ""}`;
  }

  // Helper: add text label with optional offset + leader line
  function addDimLabel(
    val,
    defaultX,
    defaultY,
    baseRotate,
    anchorX,
    anchorY,
    textAnchor = "middle",
    centerY = false,
  ) {
    const lox = rtp(dim.textOffsetX || 0, scale);
    const loy = rtp(dim.textOffsetY || 0, scale);
    const tx = defaultX + lox;
    const ty = defaultY + loy;
    const hasOffset = Math.abs(lox) > 0.5 || Math.abs(loy) > 0.5;

    // Total rotation = base (0 or -90) + user textRotation
    const userRot = dim.textRotation || 0;
    const totalRot = (baseRotate || 0) + userRot;
    const rotAttr = totalRot !== 0 ? `rotate(${totalRot}, ${tx}, ${ty})` : null;

    // Leader line from dimension-line anchor to text when offset
    if (hasOffset) {
      g.appendChild(
        se("line", {
          x1: anchorX,
          y1: anchorY,
          x2: tx,
          y2: ty,
          stroke,
          "stroke-width": sw * 0.8,
          "stroke-dasharray": `${sw * 3} ${sw * 2}`,
          "pointer-events": "none",
        }),
      );
    }

    // White background rect behind text (also serves as hit area for dragging)
    // 寸法値のデフォルトフォントはスキーマ既定の "Helvetica,Arial,sans-serif"（PDF出力の
    // フォント解決の都合。renderer.js 内の他箇所と同じデフォルト）。
    const fontFamily = dim.fontFamily || "Helvetica,Arial,sans-serif";
    const pad = ts * 0.25;
    const bgW = _measureDimLabelWidth(val, ts, fontFamily) + pad * 2;
    const bgH = ts * 0.82 + pad; // ascender height + top padding
    // 縦の寸法線は defaultY が既にセグメントの中点（my）なので、背景ボックスも
    // その中点に対して上下中央になるよう配置する。横の寸法線はこれまで通り
    // 寸法線の上にテキストが乗る配置（ベースライン基準）を維持する。
    const bgY = centerY ? ty - (bgH + pad) / 2 : ty - ts * 0.82 - pad;
    const bgX =
      textAnchor === "end"
        ? tx - bgW
        : textAnchor === "start"
          ? tx
          : tx - bgW / 2;
    // デフォルトは背景なし。labelBg === true のときだけ表示する
    // （ドラッグ用の当たり判定はどちらの場合も透明で維持する）
    const showLabelBg = dim.labelBg === true;
    const hitR = se("rect", {
      x: bgX,
      y: bgY,
      width: bgW,
      height: bgH + pad,
      fill: showLabelBg ? "white" : "none",
      "fill-opacity": showLabelBg ? "0.85" : "0",
      stroke: "none",
      rx: ts * 0.15,
      "data-dim-label": dim.id,
      cursor: "move",
      "pointer-events": "all",
    });
    if (rotAttr) hitR.setAttribute("transform", rotAttr);
    g.appendChild(hitR);

    // SVG <text> はフォントによって stroke 交差部が透明穴になり、
    // 白背景 rect が透けて見える。foreignObject で DOM テキスト描画する。
    const labelFo = se("foreignObject", {
      x: bgX,
      y: bgY,
      width: bgW,
      height: bgH + pad,
      overflow: "visible",
      "pointer-events": "none",
    });
    const labelDiv = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "div",
    );
    labelDiv.className = "millrect-dim-label";
    labelDiv.style.fontSize = `${ts}px`;
    labelDiv.style.fontFamily = fontFamily;
    labelDiv.style.color = stroke;
    labelDiv.style.lineHeight = `${bgH + pad}px`;
    labelDiv.style.height = "100%";
    labelDiv.style.display = "flex";
    labelDiv.style.alignItems = "center";
    labelDiv.style.justifyContent =
      textAnchor === "end"
        ? "flex-end"
        : textAnchor === "start"
          ? "flex-start"
          : "center";
    labelDiv.style.whiteSpace = "nowrap";
    labelDiv.style.userSelect = "none";
    labelDiv.style.margin = "0";
    labelDiv.style.padding = "0";
    labelDiv.textContent = String(val);
    labelFo.appendChild(labelDiv);
    if (rotAttr) labelFo.setAttribute("transform", rotAttr);
    g.appendChild(labelFo);
  }

  if (dim.dimensionType === "radius") {
    // 中心から円弧へ向かう寸法線＋円弧上の矢印。to が円弧の外なら引出線を延長し、
    // その先に値を置く（textOffsetX/Y でドラッグ移動可）。
    // arcAngles（度・ワールド）がある場合は矢印方向を角丸の 1/4 円弧内に収める。
    const cx = rtp(dim.center.x, scale), cy = rtp(dim.center.y, scale);
    const px = rtp(dim.to.x, scale), py = rtp(dim.to.y, scale);
    const toLen = Math.hypot(px - cx, py - cy);
    const rP = Number(dim.radius) > 0 ? rtp(dim.radius, scale) : toLen;
    let ang = toLen > 1e-6 ? Math.atan2(py - cy, px - cx) : -Math.PI / 4;
    if (Array.isArray(dim.arcAngles) && dim.arcAngles.length === 2) {
      ang = _clampAngleToArc(ang, dim.arcAngles[0] * Math.PI / 180, dim.arcAngles[1] * Math.PI / 180);
    }
    const ux = Math.cos(ang), uy = Math.sin(ang);
    const ax = cx + ux * rP, ay = cy + uy * rP;
    const outside = toLen > rP + 0.01;
    // 引出線の終点: 円弧の外なら to（角度クランプ時は折れ線になる）、内なら円弧上
    const ex = outside ? px : ax, ey = outside ? py : ay;
    g.appendChild(se("line", { x1: cx, y1: cy, x2: ax, y2: ay, stroke, "stroke-width": sw, "pointer-events": "none" }));
    addHitLine(g, cx, cy, ax, ay);
    if (outside) {
      g.appendChild(se("line", { x1: ax, y1: ay, x2: ex, y2: ey, stroke, "stroke-width": sw, "pointer-events": "none" }));
      addHitLine(g, ax, ay, ex, ey);
    }
    // arrowHead は「angle 方向に開く」向きで描くため、円弧に外向きで当てるには逆向きを渡す
    arrowHead(g, ax, ay, ang + Math.PI, 2.5, stroke, arrowStyle);
    const label = `R${formatDimValue(dimensionValueMM(dim))}`;
    const gapP = ts * 0.3;
    if (outside) {
      const right = ex >= cx;
      addDimLabel(label, ex + (right ? gapP : -gapP), ey + ts * 0.35, 0, ex, ey, right ? "start" : "end", false);
    } else {
      addDimLabel(label, (cx + ax) / 2, (cy + ay) / 2 - ts * 0.4, 0, (cx + ax) / 2, (cy + ay) / 2);
    }
  } else if (dim.dimensionType === "horizontal") {
    const x1 = rtp(dim.from.x, scale);
    const yf = rtp(dim.from.y, scale);
    const x2 = rtp(dim.to.x, scale);
    const offP = rtp(dim.offset || -80, scale);
    const dimY = yf + offP;
    const above = offP < 0;
    const ey1 = above ? yf - gap : yf + gap;
    const ey2 = dimY + (above ? over : -over);
    addHitLine(g, x1, ey1, x1, ey2);
    addHitLine(g, x2, ey1, x2, ey2);
    addHitLine(g, x1, dimY, x2, dimY);
    g.appendChild(
      se("line", {
        x1,
        y1: ey1,
        x2: x1,
        y2: ey2,
        stroke,
        "stroke-width": sw,
        "pointer-events": "none",
      }),
    );
    g.appendChild(
      se("line", {
        x1: x2,
        y1: ey1,
        x2: x2,
        y2: ey2,
        stroke,
        "stroke-width": sw,
        "pointer-events": "none",
      }),
    );
    g.appendChild(
      se("line", {
        x1,
        y1: dimY,
        x2,
        y2: dimY,
        stroke,
        "stroke-width": sw,
        "pointer-events": "none",
      }),
    );
    arrowHead(g, x1, dimY, 0, 2.5, stroke, arrowStyle);
    arrowHead(g, x2, dimY, Math.PI, 2.5, stroke, arrowStyle);
    const rawVal = dimensionValueMM(dim);
    const mx = (x1 + x2) / 2;
    const defaultTy = dimY - ts * 0.7;
    addDimLabel(formatDimValue(rawVal), mx, defaultTy, null, mx, dimY);
  } else if (dim.dimensionType === "vertical") {
    const xf = rtp(dim.from.x, scale);
    const y1 = rtp(dim.from.y, scale);
    const y2 = rtp(dim.to.y, scale);
    const offP = rtp(dim.offset || -80, scale);
    const dimX = xf + offP;
    const left = offP < 0;
    const ex1 = left ? xf - gap : xf + gap;
    const ex2 = dimX + (left ? over : -over);
    addHitLine(g, ex1, y1, ex2, y1);
    addHitLine(g, ex1, y2, ex2, y2);
    addHitLine(g, dimX, y1, dimX, y2);
    g.appendChild(
      se("line", {
        x1: ex1,
        y1,
        x2: ex2,
        y2: y1,
        stroke,
        "stroke-width": sw,
        "pointer-events": "none",
      }),
    );
    g.appendChild(
      se("line", {
        x1: ex1,
        y1: y2,
        x2: ex2,
        y2: y2,
        stroke,
        "stroke-width": sw,
        "pointer-events": "none",
      }),
    );
    g.appendChild(
      se("line", {
        x1: dimX,
        y1,
        x2: dimX,
        y2,
        stroke,
        "stroke-width": sw,
        "pointer-events": "none",
      }),
    );
    arrowHead(g, dimX, y1, Math.PI / 2, 2.5, stroke, arrowStyle);
    arrowHead(g, dimX, y2, -Math.PI / 2, 2.5, stroke, arrowStyle);
    const rawVal = dimensionValueMM(dim);
    const my = (y1 + y2) / 2;
    const defaultTx = dimX - ts * 0.5;
    addDimLabel(
      formatDimValue(rawVal),
      defaultTx,
      my,
      0,
      dimX,
      my,
      "end",
      true,
    );
  }
  return g;
}

// ── Renderer ──────────────────────────────────────────────────
let _svg = null,
  _vp = null,
  _marquee = null,
  _renderTarget = null,
  _activeCullBox = null;

const VIEWPORT_CULL_SHAPE_THRESHOLD = 250;
const VIEWPORT_CULL_OVERSCAN = 1.5;
const COMPLEX_PATH_HIT_STROKE_PX = 12;

const RENDER_ROOT_ORDER = [
  "paper-root",
  "reference-underlay-root",
  "reference-scale-root",
  "grid-root",
  "shape-layer-root",
  "view-guide-root",
  "reference-overlay-root",
  "hover-root",
  "selection-root",
  "interaction-overlay-root",
  "preview-root",
  "snap-root",
];

function _ensureRenderRoot(id) {
  let root = _vp.querySelector(`:scope > #${_cssEsc(id)}`);
  if (!root) root = se("g", { id });
  return root;
}

function _syncRenderRoots() {
  const roots = Object.fromEntries(
    RENDER_ROOT_ORDER.map((id) => [id, _ensureRenderRoot(id)]),
  );
  const orderedRoots = RENDER_ROOT_ORDER.map((id) => roots[id]);
  const currentChildren = Array.from(_vp.children);
  // 通常の描画後はルート順が既に正しい。ここで既存ノードへ insertBefore を
  // 繰り返すと、選択枠だけの更新でも巨大な shape-root（100穴 Boolean path 等）を
  // DOM 上で抜き差しし、Chromium が全輪郭を再ラスタライズしてしまう。
  if (
    orderedRoots.every((root, index) => currentChildren[index] === root)
  ) {
    return roots;
  }
  const rootSet = new Set(Object.values(roots));
  const firstTransient = Array.from(_vp.children).find(
    (node) => !rootSet.has(node),
  );
  for (const id of RENDER_ROOT_ORDER) {
    _vp.insertBefore(roots[id], firstTransient || null);
  }
  return roots;
}

function _captureLayer(root, draw) {
  root.replaceChildren();
  const previousTarget = _renderTarget;
  _renderTarget = root;
  try {
    draw();
  } finally {
    _renderTarget = previousTarget;
  }
}

function _appendRenderNode(node) {
  (_renderTarget || _vp).appendChild(node);
}

function _appendToRenderRoot(id, node) {
  const root = _ensureRenderRoot(id);
  _syncRenderRoots();
  root.appendChild(node);
}

function _clearRenderRoot(id) {
  if (!_vp) return;
  const root = _vp.querySelector(`:scope > #${_cssEsc(id)}`);
  if (root) root.replaceChildren();
}

function _replaceRenderRoot(id, draw) {
  const root = _ensureRenderRoot(id);
  _syncRenderRoots();
  _captureLayer(root, draw);
  root.removeAttribute("data-render-sig");
  return root;
}

function _renderLayer(root, sig, draw) {
  const nextSig = String(sig);
  if (root.getAttribute("data-render-sig") === nextSig) return false;
  _captureLayer(root, draw);
  root.setAttribute("data-render-sig", nextSig);
  return true;
}

function _clearLayer(root) {
  if (!root.hasChildNodes() && !root.hasAttribute("data-render-sig")) return;
  root.replaceChildren();
  root.removeAttribute("data-render-sig");
}

function _scaleSig(scale) {
  return scale ? `${scale.numerator}/${scale.denominator}` : "1/1";
}

function _pageDocVersion() {
  return typeof getDocumentRenderVersion === "function"
    ? getDocumentRenderVersion()
    : 0;
}

function _referenceImageSig(page) {
  const img = page.referenceImage;
  if (!img?.dataUrl) return "none";
  return JSON.stringify({
    scale: _scaleSig(page.scale),
    dataUrl: img.dataUrl,
    x: img.x,
    y: img.y,
    width: img.width,
    height: img.height,
    opacity: img.opacity ?? 0.45,
  });
}

function _selectionSig(page, selIds, zoom) {
  const items = [];
  for (const id of selIds || []) {
    const res = typeof findShapeById === "function" ? findShapeById(id) : null;
    if (!res || res.page !== page) continue;
    items.push(_shapeSig(res.shape, page.scale));
  }
  return [
    page.id,
    _scaleSig(page.scale),
    zoom,
    selIds.join(","),
    items.join(";"),
    typeof _bezierEditId !== "undefined" ? _bezierEditId || "" : "",
    typeof _vertexEditId !== "undefined" ? _vertexEditId || "" : "",
    touchUiScale(), // タッチ⇄マウス切替でハンドルの大きさが変わる
  ].join("|");
}

function _pageShapeCount(page) {
  return (
    (page.dimensions || []).length +
    (page.layers || []).reduce(
      (sum, layer) => sum + (layer.shapes || []).length,
      0,
    )
  );
}

function _visiblePaperBox() {
  if (!_svg) return null;
  const state = getState();
  const zoom = state.zoom || 1;
  const rect = _svg.getBoundingClientRect();
  return {
    x: -state.panX / zoom,
    y: -state.panY / zoom,
    w: rect.width / zoom,
    h: rect.height / zoom,
  };
}

function _viewportCullBox() {
  const visible = _visiblePaperBox();
  if (!visible) return null;
  const margin = Math.max(visible.w, visible.h) * VIEWPORT_CULL_OVERSCAN;
  return {
    x: visible.x - margin,
    y: visible.y - margin,
    w: visible.w + margin * 2,
    h: visible.h + margin * 2,
  };
}

function _boxContains(outer, inner) {
  if (!outer || !inner) return true;
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h
  );
}

function _boxIntersects(a, b) {
  return ViewportCulling.boxIntersects(a, b);
}

function _cullSig(cullBox) {
  if (!cullBox) return "all";
  return [
    Math.round(cullBox.x),
    Math.round(cullBox.y),
    Math.round(cullBox.w),
    Math.round(cullBox.h),
  ].join(",");
}

function initRenderer(svgElement) {
  _svg = svgElement;
  _svg.appendChild(se("defs"));
  _vp = se("g", { id: "vp" });
  _svg.appendChild(_vp);
}

function realToPaper(v, scale) {
  return realToPaperDist(v, scale);
}

// Measure text in paper units using a hidden DOM element (matches foreignObject layout)
let _textMeasureEl = null;
const _textLayoutDomCache = new Map();
const TEXT_LAYOUT_DOM_CACHE_LIMIT = 400;

function _textLayoutDomCacheKey(shape, paperWidth) {
  return JSON.stringify({
    id: shape.id || "",
    text: shape.text ?? "",
    width: paperWidth != null && paperWidth > 0 ? paperWidth : null,
    fontSize: shape.fontSize ?? 3.5,
    fontFamily: normalizeTextFontFamily(shape.fontFamily),
    fontWeight: shape.fontWeight === "bold" ? "700" : "400",
    textAlign: shape.textAlign || "left",
    lineHeight: textShapeLineHeight(shape),
  });
}

function _cacheTextLayoutDom(key, value) {
  if (_textLayoutDomCache.size >= TEXT_LAYOUT_DOM_CACHE_LIMIT) {
    _textLayoutDomCache.delete(_textLayoutDomCache.keys().next().value);
  }
  _textLayoutDomCache.set(key, value);
  return value;
}

function measureTextHeight(shape, paperWidth) {
  return measureTextLayout(shape, paperWidth).h;
}

function measureTextWidth(shape, scale) {
  scale = scale || getCurrentPage()?.scale;
  if (textHasFixedWidth(shape) && scale) {
    return realToPaper(shape.width, scale);
  }
  return measureTextLayout(shape, null).w;
}

function applyTextShapeInset(el, layout) {
  el.style.marginTop = layout?.insetTop ? `${layout.insetTop}px` : "0";
  el.style.marginLeft = layout?.insetLeft ? `${layout.insetLeft}px` : "0";
}

function _getTextMeasureEl() {
  if (!_textMeasureEl) {
    _textMeasureEl = document.createElement("div");
    _textMeasureEl.className = "millrect-text-measure";
    document.body.appendChild(_textMeasureEl);
  }
  return _textMeasureEl;
}

function textShapeLineHeight(shape) {
  const lh = Number(shape?.lineHeight);
  if (!Number.isFinite(lh)) return 1;
  return Math.max(0.5, Math.min(4, lh));
}

function textShapeInkColor(shape) {
  const valid = (c) =>
    typeof c === "string" &&
    c &&
    c !== "none" &&
    c !== "transparent" &&
    !/^rgba?\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/i.test(c);
  if (valid(shape?.fill)) return shape.fill;
  if (valid(shape?.stroke)) return shape.stroke;
  return "#1a1a2e";
}

function applyTextShapeElementStyle(el, shape) {
  const fs = shape.fontSize ?? 3.5;
  const color = textShapeInkColor(shape);
  el.style.color = color;
  el.style.fontSize = `${fs}px`;
  el.style.fontFamily =
    normalizeTextFontFamily(shape.fontFamily) || DEFAULT_TEXT_FONT_FAMILY;
  el.style.fontWeight = shape.fontWeight === "bold" ? "700" : "400";
  el.style.textAlign = shape.textAlign || "left";
  el.style.lineHeight = String(textShapeLineHeight(shape));
  el.style.margin = "0";
  el.style.padding = "0";
  el.style.padding = "0";
  el.style.border = "0";
  el.style.height = "auto";
  el.style.boxSizing = "border-box";
  el.style.whiteSpace = "pre-wrap";
  el.style.wordBreak = "break-word";
}

function measureTextLayoutDom(shape, paperWidth) {
  const cacheKey = _textLayoutDomCacheKey(shape, paperWidth);
  const cached = _textLayoutDomCache.get(cacheKey);
  if (cached) return cached;
  const el = _getTextMeasureEl();
  const fs = shape.fontSize ?? 3.5;
  applyTextShapeElementStyle(el, shape);
  el.style.marginTop = "0";
  el.style.marginLeft = "0";
  if (paperWidth != null && paperWidth > 0) el.style.width = `${paperWidth}px`;
  else el.style.width = "max-content";

  const text = shape.text ?? "";
  el.textContent = text || "\u200b";

  if (!text) {
    const lh = textShapeLineHeight(shape);
    return _cacheTextLayoutDom(cacheKey, {
      w: Math.max(fs * 0.25, 1),
      h: fs * lh,
      insetTop: 0,
      insetLeft: 0,
    });
  }

  const elRect = el.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(el);
  const rects = [...range.getClientRects()].filter((r) => r.width || r.height);

  if (rects.length > 0) {
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const r of rects) {
      minX = Math.min(minX, r.left);
      minY = Math.min(minY, r.top);
      maxX = Math.max(maxX, r.right);
      maxY = Math.max(maxY, r.bottom);
    }
    const insetTop = Math.max(0, elRect.top - minY);
    const insetLeft = Math.max(0, minX - elRect.left);
    const pad = Math.max(0.5, fs * 0.06);
    return _cacheTextLayoutDom(cacheKey, {
      w: Math.max(1, maxX - minX + pad),
      h: Math.max(1, maxY - minY + pad * 0.25),
      insetTop,
      insetLeft,
    });
  }

  const w = Math.max(1, el.scrollWidth);
  const h = Math.max(el.scrollHeight, fs);
  return _cacheTextLayoutDom(cacheKey, {
    w: w + fs * 0.1,
    h,
    insetTop: 0,
    insetLeft: 0,
  });
}

function measureTextLayout(shape, paperWidth) {
  return measureTextLayoutDom(shape, paperWidth);
}

function measureTextOutlineMetricsDom(shape, scale) {
  const boxPaperW = textPaperWidth(shape, scale);
  const layout = measureTextLayoutDom(shape, boxPaperW);
  const anchorPaper = {
    x: realToPaper(shape.x, scale),
    y: realToPaper(shape.y, scale),
  };
  const fs = shape.fontSize ?? 3.5;
  const lh = textShapeLineHeight(shape);

  const el = _getTextMeasureEl();
  applyTextShapeElementStyle(el, shape);
  applyTextShapeInset(el, layout);
  if (boxPaperW > 0) el.style.width = `${boxPaperW}px`;
  else el.style.width = "max-content";

  const fullText = shape.text ?? "";
  el.textContent = fullText || "\u200b";
  const elRect = el.getBoundingClientRect();
  const textLines = fullText.split("\n");
  const textNode = el.firstChild;
  const lines = [];
  let offset = 0;

  for (let lineIndex = 0; lineIndex < textLines.length; lineIndex++) {
    const lineText = textLines[lineIndex];
    let xPaper = anchorPaper.x;
    let yTopPaper = anchorPaper.y + lineIndex * fs * lh;

    if (
      lineText.length > 0 &&
      textNode &&
      textNode.nodeType === Node.TEXT_NODE
    ) {
      const range = document.createRange();
      range.setStart(textNode, offset);
      range.setEnd(textNode, offset + lineText.length);
      const rects = [...range.getClientRects()].filter(
        (r) => r.width || r.height,
      );
      if (rects.length > 0) {
        const r = rects[0];
        xPaper = anchorPaper.x + (r.left - elRect.left);
        // 1行目は foreignObject 上端 = インク上端（inset 補正済み）
        yTopPaper =
          lineIndex === 0
            ? anchorPaper.y
            : anchorPaper.y + (r.top - elRect.top);
      }
    } else if (lineIndex > 0 && lines[lineIndex - 1]) {
      yTopPaper = lines[lineIndex - 1].yTopPaper + fs * lh;
    }

    lines.push({
      text: lineText,
      lineIndex,
      xPaper,
      yTopPaper,
    });
    offset += lineText.length;
    if (lineIndex < textLines.length - 1) offset += 1;
  }

  return { anchorPaper, layoutPaper: layout, lines };
}

function measureTextOutlineMetrics(shape, scale) {
  if (shape?.id && typeof getTextNativeLayoutMetrics === "function") {
    const cached = getTextNativeLayoutMetrics(shape.id, shape, scale);
    if (cached?.lines) return cached;
  }
  return measureTextOutlineMetricsDom(shape, scale);
}

function textHasFixedWidth(shape) {
  return shape.width != null && shape.width > 0;
}

function getTextLayoutBoxPaper(shape, scale) {
  const anchorX = realToPaper(shape.x, scale);
  const anchorY = realToPaper(shape.y, scale);
  const fixedW = textHasFixedWidth(shape);
  const pw = textPaperWidth(shape, scale);
  const layout = measureTextLayout(shape, pw);

  return {
    x: anchorX,
    y: anchorY,
    w: fixedW ? pw : layout.w,
    h: layout.h,
  };
}

function computeTextRealWidth(shape, scale) {
  scale = scale || getCurrentPage().scale;
  const bb = getTextLayoutBoxPaper(shape, scale);
  return paperToRealDist(bb.w, scale);
}

function textPaperWidth(shape, scale) {
  if (textHasFixedWidth(shape)) return realToPaper(shape.width, scale);
  return measureTextWidth(shape, scale);
}

let _rafPending = false;

function render() {
  if (_rafPending) return;
  _rafPending = true;
  requestAnimationFrame(_doRender);
}

// パン専用の軽量更新。パンは vp の translate が変わるだけで、図形・グリッド・
// 選択ハンドル等の中身は一切変わらない（ズームと違いストローク幅 1/zoom にも
// 影響しない）。フルレンダーを呼ばず transform だけ書き換える。
function applyViewportTransform() {
  if (!_vp || _isPrintRenderMode()) return;
  const state = getState();
  _vp.setAttribute(
    "transform",
    `translate(${state.panX},${state.panY}) scale(${state.zoom})`,
  );
  if (_activeCullBox && !_boxContains(_activeCullBox, _visiblePaperBox())) {
    render();
  }
}

function _isPrintRenderMode() {
  return document.getElementById("app")?.classList.contains("mode-print");
}

function _doRender() {
  _rafPending = false;
  if (!_svg || !_vp) return;
  const state = getState();
  const page = getCurrentPage();
  const { width: pw, height: ph } = getPaperDimensions(page);
  const printMode = _isPrintRenderMode();
  const renderZoom = printMode ? 1 : state.zoom;
  const cullBox =
    !printMode && _pageShapeCount(page) > VIEWPORT_CULL_SHAPE_THRESHOLD
      ? _viewportCullBox()
      : null;
  _activeCullBox = cullBox;
  if (printMode) {
    _svg.setAttribute("viewBox", `0 0 ${pw} ${ph}`);
    _svg.setAttribute("preserveAspectRatio", "xMinYMin meet");
  } else {
    _svg.removeAttribute("viewBox");
    _svg.removeAttribute("preserveAspectRatio");
  }
  _vp.setAttribute(
    "transform",
    printMode
      ? "translate(0,0) scale(1)"
      : `translate(${state.panX},${state.panY}) scale(${state.zoom})`,
  );
  const roots = _syncRenderRoots();
  _renderLayer(roots["paper-root"], `paper|${pw}|${ph}|${renderZoom}`, () =>
    renderPaper(pw, ph, renderZoom),
  );
  const refSelected =
    !printMode &&
    typeof isReferenceImageSelected === "function" &&
    isReferenceImageSelected();
  if (page.referenceImage?.dataUrl && (!refSelected || printMode)) {
    _renderLayer(
      roots["reference-underlay-root"],
      `ref-under|${_referenceImageSig(page)}|${printMode}`,
      () => renderReferenceImage(page, renderZoom),
    );
  } else {
    _clearLayer(roots["reference-underlay-root"]);
  }
  if (!printMode && typeof getReferenceScaleAnchorState === "function") {
    const anchor = getReferenceScaleAnchorState();
    if (anchor) {
      _renderLayer(
        roots["reference-scale-root"],
        `ref-scale|${JSON.stringify(anchor)}|${_scaleSig(page.scale)}|${renderZoom}`,
        () => renderReferenceScaleAnchorOverlay(anchor, page.scale, renderZoom),
      );
    } else {
      _clearLayer(roots["reference-scale-root"]);
    }
  } else {
    _clearLayer(roots["reference-scale-root"]);
  }
  if (state.showGrid && !printMode) {
    _renderLayer(roots["grid-root"], `grid|${pw}|${ph}|${renderZoom}`, () =>
      renderGrid(pw, ph, renderZoom),
    );
  } else {
    _clearLayer(roots["grid-root"]);
  }
  _renderLayer(
    roots["shape-layer-root"],
    `shapes|${_shapesSig(page)}|${printMode}|${_cullSig(cullBox)}`,
    () => renderShapes(page, printMode ? [] : state.selectedShapeIds, cullBox),
  );
  if (state.showViewGuides && !printMode) {
    _renderLayer(
      roots["view-guide-root"],
      `guides|${page.id}|${_pageDocVersion()}|${pw}|${ph}|${renderZoom}`,
      () => renderViewGuides(page, pw, ph, renderZoom),
    );
  } else {
    _clearLayer(roots["view-guide-root"]);
  }
  if (!printMode && page.referenceImage?.dataUrl && refSelected) {
    _renderLayer(
      roots["reference-overlay-root"],
      `ref-over|${_referenceImageSig(page)}|${renderZoom}`,
      () => {
        renderReferenceImage(page, renderZoom);
        renderReferenceImageEditOverlay(page, renderZoom);
      },
    );
  } else {
    _clearLayer(roots["reference-overlay-root"]);
  }
  if (!printMode && state.selectedShapeIds.length > 0) {
    _renderLayer(
      roots["selection-root"],
      `selection|${_selectionSig(page, state.selectedShapeIds, renderZoom)}`,
      () => renderSelectionHandles(state.selectedShapeIds, page, renderZoom),
    );
  } else {
    _clearLayer(roots["selection-root"]);
  }
  if (!printMode && _marquee) {
    _renderLayer(
      roots["interaction-overlay-root"],
      `marquee|${_marquee.a.x}|${_marquee.a.y}|${_marquee.b.x}|${_marquee.b.y}|${renderZoom}`,
      () => _renderMarqueeRect(_marquee.a, _marquee.b),
    );
  } else {
    _clearLayer(roots["interaction-overlay-root"]);
  }
  // ベジェ描画中のオーバーレイは再描画のたびにここで復元する。
  // render() は rAF 遅延のため、イベントハンドラ側の手動 append だけだと
  // 次フレームの replaceChildren で消えてチラつく
  if (!printMode && typeof renderBezierOverlay === "function")
    renderBezierOverlay();
  if (typeof window.__3d_render_hook === "function") window.__3d_render_hook();
}

function _renderMarqueeRect(a, b) {
  const el = se("rect", {
    id: "marquee-rect",
    fill: "rgba(37,99,235,0.08)",
    stroke: "#2563eb",
    "stroke-width": 0.5 / getState().zoom,
    "stroke-dasharray": `${3 / getState().zoom} ${2 / getState().zoom}`,
    "pointer-events": "none",
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  });
  _appendRenderNode(el);
}

function setMarquee(a, b) {
  _marquee = { a, b };
}
function clearMarquee() {
  _marquee = null;
}

function renderPaper(w, h, zoom) {
  _appendRenderNode(
    se("rect", {
      x: 2 / zoom,
      y: 2 / zoom,
      width: w,
      height: h,
      fill: "#c8c8c8",
      rx: 0.5 / zoom,
    }),
  );
  _appendRenderNode(
    se("rect", {
      x: 0,
      y: 0,
      width: w,
      height: h,
      fill: "#fff",
      stroke: "#999",
      "stroke-width": 0.3 / zoom,
    }),
  );
}

function renderReferenceImage(page, zoom) {
  const img = page.referenceImage;
  if (!img?.dataUrl) return;
  const scale = page.scale || { numerator: 1, denominator: 1 };
  const x = realToPaper(img.x, scale);
  const y = realToPaper(img.y, scale);
  const w = realToPaperDist(img.width, scale);
  const h = realToPaperDist(img.height, scale);
  const g = se("g", { id: "reference-image-layer" });
  const el = se("image", {
    href: img.dataUrl,
    x,
    y,
    width: w,
    height: h,
    opacity: img.opacity ?? 0.45,
    preserveAspectRatio: "none",
    "pointer-events": "all",
  });
  el.setAttribute("id", "reference-image");
  g.appendChild(el);
  _appendRenderNode(g);
}

function renderReferenceImageEditOverlay(page, zoom) {
  const img = page.referenceImage;
  if (!img?.dataUrl) return;
  const scale = page.scale || { numerator: 1, denominator: 1 };
  const sw = 0.35 / zoom;
  const hs = (5.5 * touchUiScale()) / zoom;
  const x = realToPaper(img.x, scale);
  const y = realToPaper(img.y, scale);
  const w = realToPaperDist(img.width, scale);
  const h = realToPaperDist(img.height, scale);
  const cx = x + w / 2;
  const cy = y + h / 2;
  const pts = [
    [x, y],
    [cx, y],
    [x + w, y],
    [x + w, cy],
    [x + w, y + h],
    [cx, y + h],
    [x, y + h],
    [x, cy],
  ];
  const g = se("g", {
    id: "reference-image-edit-overlay",
    style: "user-select:none;-webkit-user-select:none",
  });

  g.appendChild(
    se("rect", {
      x: x - 1 / zoom,
      y: y - 1 / zoom,
      width: w + 2 / zoom,
      height: h + 2 / zoom,
      fill: "none",
      stroke: "#2563eb",
      "stroke-width": sw,
      "stroke-dasharray": `${4 / zoom} ${2 / zoom}`,
      "pointer-events": "none",
    }),
  );

  for (let i = 0; i < pts.length; i++) {
    const [hx, hy] = pts[i];
    g.appendChild(
      se("rect", {
        x: hx - hs / 2,
        y: hy - hs / 2,
        width: hs,
        height: hs,
        fill: "#fff",
        stroke: "#2563eb",
        "stroke-width": sw,
        "data-ref-hi": String(i),
        cursor: HANDLE_CURSORS[i],
      }),
    );
  }

  _appendRenderNode(g);
}

function renderReferenceScaleAnchorOverlay(anchor, scale, zoom) {
  const g = se("g", { id: "reference-scale-anchor", "pointer-events": "none" });
  const rtp = (v) => realToPaper(v, scale);
  const dotR = 4 / zoom;
  const strokeW = 1.5 / zoom;
  const dash = `${6 / zoom} ${4 / zoom}`;

  const addDot = (pt, fill) => {
    g.appendChild(
      se("circle", {
        cx: rtp(pt.x),
        cy: rtp(pt.y),
        r: dotR,
        fill,
        stroke: "#fff",
        "stroke-width": strokeW,
      }),
    );
  };

  if (anchor.from) addDot(anchor.from, "#2563eb");
  if (anchor.to) addDot(anchor.to, "#dc2626");

  const lineEnd = anchor.to || anchor.cursor;
  if (anchor.from && lineEnd) {
    g.appendChild(
      se("line", {
        x1: rtp(anchor.from.x),
        y1: rtp(anchor.from.y),
        x2: rtp(lineEnd.x),
        y2: rtp(lineEnd.y),
        stroke: "#2563eb",
        "stroke-width": strokeW,
        "stroke-dasharray": dash,
      }),
    );
  }

  _appendRenderNode(g);
}

// ── ビューガイド（見通し線）──────────────────────────────────
//
// 他ページの正投影ビューの輪郭位置を、共有する 3D 軸に沿って現在ページへ
// 投影し、破線ガイドとして表示する（製図の「見通し線」相当）。
// 軸対応は 3d-view.js の _profileToThreeShapesForView / _applyViewTransform
// と同じ規約に従う:
//   X(幅) t∈[0,W] / Y(高さ) t∈[0,H] / Z(奥行) t∈[0,D]
// dir=-1 はビュー内でページ座標が軸と逆向きに走ることを示す。
const _VIEW_GUIDE_AXES = {
  top: { x: { axis: "X", dir: 1 }, y: { axis: "Z", dir: -1 } },
  bottom: { x: { axis: "X", dir: 1 }, y: { axis: "Z", dir: 1 } },
  front: { x: { axis: "X", dir: 1 }, y: { axis: "Y", dir: -1 } },
  back: { x: { axis: "X", dir: -1 }, y: { axis: "Y", dir: -1 } },
  right: { x: { axis: "Z", dir: 1 }, y: { axis: "Y", dir: -1 } },
  left: { x: { axis: "Z", dir: -1 }, y: { axis: "Y", dir: -1 } },
};

function _guideViewType(type) {
  if (!type) return null;
  if (type === "section" || type === "detail" || type === "plan") return "top";
  return _VIEW_GUIDE_AXES[type] ? type : null;
}

function _guideFrameForPage(page) {
  if (typeof extractProfilesFromPage !== "function") return null;
  // 不正な図形で Profile 抽出が失敗しても描画を止めない
  let profiles;
  try {
    profiles = extractProfilesFromPage(page);
  } catch {
    return null;
  }
  const boxes = profiles.map((p) => p.bbox).filter(Boolean);
  if (!boxes.length) return null;
  const minX = Math.min(...boxes.map((b) => b.x));
  const minY = Math.min(...boxes.map((b) => b.y));
  const maxX = Math.max(...boxes.map((b) => b.x + b.w));
  const maxY = Math.max(...boxes.map((b) => b.y + b.h));
  return { minX, minY, w: maxX - minX, h: maxY - minY, boxes };
}

// ガイド位置を計算して返す（描画とスナップで共用）。
// 戻り値: { v: Map(paperX→出典ビュー名), h: Map(paperY→出典ビュー名) } | null
function computeViewGuides(page) {
  const curType = _guideViewType(page.viewDefinition?.type);
  const curAxes = curType && _VIEW_GUIDE_AXES[curType];
  if (!curAxes) return null;
  const state = getState();
  const curFrame = _guideFrameForPage(page);

  // paper 座標（丸め）→ 出典ビュー名。重複ガイドを統合する
  const vGuides = new Map();
  const hGuides = new Map();

  for (const other of state.pages) {
    if (other.id === page.id) continue;
    const oType = _guideViewType(other.viewDefinition?.type);
    const oAxes = oType && _VIEW_GUIDE_AXES[oType];
    if (!oAxes) continue;
    const oFrame = _guideFrameForPage(other);
    if (!oFrame) continue;

    for (const oPageAxis of ["x", "y"]) {
      const oMap = oAxes[oPageAxis];
      for (const cPageAxis of ["x", "y"]) {
        const cMap = curAxes[cPageAxis];
        if (oMap.axis !== cMap.axis) continue;
        const oMin = oPageAxis === "x" ? oFrame.minX : oFrame.minY;
        const oSize = oPageAxis === "x" ? oFrame.w : oFrame.h;
        // 現ページがまだ空のときは出典ビューと同じ位置に重ねて表示する
        // （上面図の真下に正面図を描く製図配置を想定）
        let cMin, cSize;
        if (curFrame) {
          cMin = cPageAxis === "x" ? curFrame.minX : curFrame.minY;
          cSize = cPageAxis === "x" ? curFrame.w : curFrame.h;
        } else {
          cMin = oMin;
          cSize = oSize;
        }
        for (const bb of oFrame.boxes) {
          const vals =
            oPageAxis === "x" ? [bb.x, bb.x + bb.w] : [bb.y, bb.y + bb.h];
          for (const v of vals) {
            const t = oMap.dir > 0 ? v - oMin : oSize - (v - oMin);
            const cl = cMap.dir > 0 ? t : cSize - t;
            const paper = realToPaper(cMin + cl, page.scale);
            const key = Math.round(paper * 100) / 100;
            (cPageAxis === "x" ? vGuides : hGuides).set(key, oType);
          }
        }
      }
    }
  }

  return { v: vGuides, h: hGuides };
}

// スナップ用ガイド取得（ページ単位キャッシュ）。
// 戻り値: { v: [paperX...], h: [paperY...] } | null
let _viewGuidesCache = null; // { pageId, guides }
function getViewSnapGuides() {
  const state = getState();
  if (!state.showViewGuides) return null;
  const page = getCurrentPage();
  if (!_viewGuidesCache || _viewGuidesCache.pageId !== page.id) {
    _viewGuidesCache = { pageId: page.id, guides: computeViewGuides(page) };
  }
  const g = _viewGuidesCache.guides;
  if (!g || (!g.v.size && !g.h.size)) return null;
  return { v: [...g.v.keys()], h: [...g.h.keys()] };
}

function renderViewGuides(page, pw, ph, zoom) {
  const guides = computeViewGuides(page);
  _viewGuidesCache = { pageId: page.id, guides };
  if (!guides) return;
  const { v: vGuides, h: hGuides } = guides;
  if (!vGuides.size && !hGuides.size) return;
  const g = se("g", { id: "view-guides", "pointer-events": "none" });
  const sw = 1 / zoom;
  const dash = `${6 / zoom} ${4 / zoom}`;
  const fontSize = 9 / zoom;
  const guideLine = (attrs) =>
    g.appendChild(
      se("line", {
        stroke: "#0ea5e9",
        "stroke-width": sw,
        "stroke-dasharray": dash,
        opacity: "0.55",
        ...attrs,
      }),
    );
  const guideLabel = (x, y, viewType, vertical) => {
    const label =
      typeof t === "function"
        ? t("view.type." + viewType).replace(/\s*\([^)]*\)\s*$/, "")
        : viewType;
    const el = se("text", {
      x,
      y,
      fill: "#0ea5e9",
      opacity: "0.7",
      "font-size": fontSize,
      "font-family": "sans-serif",
      ...(vertical ? { transform: `rotate(90 ${x} ${y})` } : {}),
    });
    el.textContent = label;
    g.appendChild(el);
  };
  for (const [px, oType] of vGuides) {
    guideLine({ x1: px, y1: 0, x2: px, y2: ph });
    guideLabel(px + 2 / zoom, 2 / zoom, oType, true);
  }
  for (const [py, oType] of hGuides) {
    guideLine({ x1: 0, y1: py, x2: pw, y2: py });
    guideLabel(2 / zoom, py - 2 / zoom, oType, false);
  }
  _appendRenderNode(g);
}

// グリッドは 10mm タイルの <pattern> 1 枚 ＋ それを塗る <rect> 1 枚で描く。
// 以前は用紙サイズに比例した数千本の <line> を毎フレーム生成していた
// （A4 横で ~5000 要素）。pattern 化で要素数を用紙サイズと無関係な定数に抑える。
function renderGrid(pw, ph, zoom) {
  const show1 = zoom >= 1.5;
  const show5 = zoom >= 1.0;
  const TILE = 10; // 10mm メジャータイル
  const defs = _svg.querySelector("defs");
  // ズームでストローク幅(=1/zoom)と表示レベルが変わるため毎回作り直す（≤ ~20 要素）
  defs.querySelector("#grid-pattern")?.remove();
  const pat = se("pattern", {
    id: "grid-pattern",
    patternUnits: "userSpaceOnUse",
    width: TILE,
    height: TILE,
    x: 0,
    y: 0,
  });
  const ln = (x1, y1, x2, y2, stroke, sw) =>
    pat.appendChild(se("line", { x1, y1, x2, y2, stroke, "stroke-width": sw }));
  if (show1) {
    for (let mm = 1; mm < TILE; mm++) {
      if (mm % 5 === 0) continue;
      ln(mm, 0, mm, TILE, "#ebebeb", 0.15 / zoom);
      ln(0, mm, TILE, mm, "#ebebeb", 0.15 / zoom);
    }
  }
  if (show5) {
    ln(5, 0, 5, TILE, "#ddd", 0.2 / zoom);
    ln(0, 5, TILE, 5, "#ddd", 0.2 / zoom);
  }
  // 10mm メジャー線はタイル境界（x=0 / y=0）に置く。タイリングで全面に繰り返される
  ln(0, 0, 0, TILE, "#ccc", 0.3 / zoom);
  ln(0, 0, TILE, 0, "#ccc", 0.3 / zoom);
  defs.appendChild(pat);
  _appendRenderNode(
    se("rect", {
      id: "grid",
      x: 0,
      y: 0,
      width: pw,
      height: ph,
      fill: "url(#grid-pattern)",
      "pointer-events": "none",
    }),
  );
}

// ── 図形レイヤーのキャッシュ（変更検知）─────────────────────────
// renderShape は (shape, scale) のみに依存し zoom / 選択状態には依存しない。
// そのため図形が変わっていないフレーム（パン・ズーム・マーキー・スナップ・
// 描画プレビュー・選択切替）では #shape-root を作り直さず再利用でき、
// DOM 生成とテキスト reflow をまるごと省ける。
let _shapeRootCache = null; // { sig, node }

function invalidateShapeCache() {
  _shapeRootCache = null;
}

// 図形描画結果を決める入力だけを署名化する。テキストは HarfBuzz の非同期計測
// （text-outline.js）でレイアウトが後から変わるため、そのバージョンも含める。
function _shapesSig(page) {
  const tlv =
    typeof textLayoutCacheVersion === "function" ? textLayoutCacheVersion() : 0;
  const sc = page.scale
    ? `${page.scale.numerator}/${page.scale.denominator}`
    : "1/1";
  const docv =
    typeof getDocumentRenderVersion === "function"
      ? getDocumentRenderVersion()
      : 0;
  const layers = page.layers
    .map(
      (l) =>
        `${l.id}:${l.visible ? 1 : 0}:${l.locked ? 1 : 0}:${l.shapes.length}`,
    )
    .join(",");
  return `${docv}|${tlv}|${page.id}|${sc}|${layers}|${(page.dimensions || []).length}`;
}

function _cssEsc(s) {
  return window.CSS && CSS.escape
    ? CSS.escape(String(s))
    : String(s).replace(/[^\w-]/g, "\\$&");
}

// 1 図形ぶんの描画結果を決める入力の署名（key reconcile 用）。
function _shapeSig(shape, scale) {
  const sc = scale ? `${scale.numerator}/${scale.denominator}` : "1/1";
  const rv =
    typeof getShapeRenderVersion === "function"
      ? getShapeRenderVersion(shape.id)
      : JSON.stringify(shape);
  const tlv =
    shape.type === "text" && typeof textLayoutCacheVersion === "function"
      ? textLayoutCacheVersion()
      : 0;
  return `${shape.id}|${shape.type}|${sc}|${rv}|${tlv}`;
}

function _setAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) el.removeAttribute(k);
    else el.setAttribute(k, v);
  }
}

function _patchSimpleShapeNode(node, shape, scale) {
  if (!node || shape.rotation || shape.flipH || shape.flipV || shape.ghost) {
    return false;
  }
  const sw = resolveStrokeWidthMm(shape.strokeWidth);
  const stroke = shape.stroke || "#1a1a2e";
  const fill = shape.fill || "none";
  const userDash = lineStyleDashArray(shape.strokeStyle, sw);
  _setAttrs(node, {
    "data-id": shape.id,
    "data-type": shape.type,
    cursor: "default",
    fill: shape.type === "image" ? null : fill,
    stroke: shape.type === "image" ? null : stroke,
    "stroke-dasharray": shape.type !== "line" ? userDash : null,
    opacity: _shapeGroupOpacity(shape),
    "data-ghost": null,
    transform: null,
  });

  if (shape.type === "line") {
    if (node.children.length !== 2) return false;
    const hit = node.children[0];
    const line = node.children[1];
    if (hit.tagName !== "line" || line.tagName !== "line") return false;
    const x1 = realToPaper(shape.x1, scale);
    const y1 = realToPaper(shape.y1, scale);
    const x2 = realToPaper(shape.x2, scale);
    const y2 = realToPaper(shape.y2, scale);
    const cap = shape.strokeLinecap || "butt";
    const roleStyle = lineRoleStyle(shape.role, sw);
    const dash = userDash || roleStyle?.dash || null;
    if (roleStyle?.opacity) node.setAttribute("opacity", roleStyle.opacity);
    _setAttrs(hit, {
      x1,
      y1,
      x2,
      y2,
      stroke: "transparent",
      "stroke-width": Math.max(sw + 3, 4),
      "stroke-linecap": cap,
      "pointer-events": "stroke",
    });
    _setAttrs(line, {
      x1,
      y1,
      x2,
      y2,
      stroke,
      "stroke-width": sw,
      "stroke-linecap": cap,
      "pointer-events": "none",
      "stroke-dasharray": dash,
    });
    return true;
  }

  if (shape.type === "rect") {
    if (shape.rxMode === "individual" || node.children.length !== 1) {
      return false;
    }
    const rect = node.children[0];
    if (rect.tagName !== "rect") return false;
    _setAttrs(rect, {
      x: realToPaper(shape.x, scale),
      y: realToPaper(shape.y, scale),
      width: realToPaper(shape.width, scale),
      height: realToPaper(shape.height, scale),
      rx: shape.rx ? realToPaper(shape.rx, scale) : null,
      stroke,
      "stroke-width": sw,
      fill,
      "pointer-events": "all",
      "stroke-dasharray": null,
    });
    return true;
  }

  if (shape.type === "circle") {
    if (node.children.length !== 1 || node.children[0].tagName !== "circle") {
      return false;
    }
    _setAttrs(node.children[0], {
      cx: realToPaper(shape.cx, scale),
      cy: realToPaper(shape.cy, scale),
      r: realToPaper(shape.r, scale),
      stroke,
      "stroke-width": sw,
      fill,
      "pointer-events": "all",
      "stroke-dasharray": null,
    });
    return true;
  }

  if (shape.type === "ellipse") {
    if (node.children.length !== 1 || node.children[0].tagName !== "ellipse") {
      return false;
    }
    _setAttrs(node.children[0], {
      cx: realToPaper(shape.cx, scale),
      cy: realToPaper(shape.cy, scale),
      rx: realToPaper(shape.rx, scale),
      ry: realToPaper(shape.ry, scale),
      stroke,
      "stroke-width": sw,
      fill,
      "pointer-events": "all",
    });
    return true;
  }

  if (shape.type === "image") {
    if (node.children.length !== 1 || node.children[0].tagName !== "image") {
      return false;
    }
    _setAttrs(node.children[0], {
      href: shape.dataUrl,
      x: realToPaper(shape.x, scale),
      y: realToPaper(shape.y, scale),
      width: realToPaper(shape.width, scale),
      height: realToPaper(shape.height, scale),
      opacity: shape.opacity ?? 1,
      preserveAspectRatio: "none",
      "pointer-events": "all",
    });
    return true;
  }

  return false;
}

// コンテナ直下の図形ノードを data-id で突合して差分更新する（React の key+memo 相当）。
// data-sig が一致するノードはそのまま再利用（DOM 生成・テキスト reflow を回避）、
// 変わったものだけ作り直し、消えたものを削除、順序を desired に合わせる。
function _reconcileShapes(container, shapes, scale, selIds) {
  const existing = new Map();
  for (const ch of Array.from(container.children)) {
    const k = ch.getAttribute("data-id");
    if (k != null) existing.set(k, ch);
  }
  const keep = new Set();
  for (const shape of shapes) {
    keep.add(shape.id);
    const sig = _shapeSig(shape, scale);
    let node = existing.get(shape.id);
    if (!node || node.getAttribute("data-sig") !== sig) {
      if (node && _patchSimpleShapeNode(node, shape, scale)) {
        node.setAttribute("data-sig", sig);
      } else {
        const fresh = renderShape(shape, scale, selIds);
        if (!fresh) {
          if (node) node.remove();
          existing.delete(shape.id);
          continue;
        }
        fresh.setAttribute("data-sig", sig);
        if (node) node.replaceWith(fresh);
        node = fresh;
        existing.set(shape.id, node);
      }
    }
    container.appendChild(node); // desired 順に並べ替え（既存ノードの移動は安価）
  }
  for (const [k, node] of existing) if (!keep.has(k)) node.remove();
}

// #shape-root のレイヤー群 + dimension-root を差分更新する。
function _shapeVisibleInCull(shape, page, cullBox, selSet) {
  return ViewportCulling.isShapeVisibleInCull(
    shape,
    page,
    cullBox,
    selSet,
    getShapeBBox,
  );
}

function _visibleShapesForRender(shapes, page, cullBox, selSet) {
  return ViewportCulling.visibleShapesForRender(
    shapes,
    page,
    cullBox,
    selSet,
    getShapeBBox,
  );
}

function _reconcileShapeRoot(root, page, selIds, cullBox) {
  const selSet = new Set(selIds || []);
  const order = [];
  for (const layer of page.layers) {
    if (!layer.visible) continue;
    let lg = root.querySelector(`:scope > #layer-${_cssEsc(layer.id)}`);
    if (!lg) lg = se("g", { id: `layer-${layer.id}` });
    lg.setAttribute("opacity", layer.locked ? "0.6" : "1");
    _reconcileShapes(
      lg,
      _visibleShapesForRender(layer.shapes, page, cullBox, selSet),
      page.scale,
      selIds,
    );
    order.push(lg);
  }
  // 寸法線アノテーションは常に最前面（レイヤーより上）
  let dg = root.querySelector(":scope > #dimension-root");
  if (!dg) dg = se("g", { id: "dimension-root" });
  _reconcileShapes(
    dg,
    _visibleShapesForRender(page.dimensions || [], page, cullBox, selSet),
    page.scale,
    selIds,
  );
  order.push(dg);

  // 非表示になったレイヤー等、不要な最上位グループを削除してから順序を整える
  const keep = new Set(order);
  for (const ch of Array.from(root.children)) if (!keep.has(ch)) ch.remove();
  for (const node of order) root.appendChild(node);
}

function renderShapes(page, selIds, cullBox = null) {
  const sig = `${_shapesSig(page)}|${_cullSig(cullBox)}`;
  if (_shapeRootCache && _shapeRootCache.sig === sig && _shapeRootCache.node) {
    _appendRenderNode(_shapeRootCache.node); // 無変更: 作り直さず再アタッチ
    return;
  }
  // 変更あり: 既存ツリーを使い回して差分更新（1 図形編集で全再構築しない）
  let root = _shapeRootCache && _shapeRootCache.node;
  if (!root) root = se("g", { id: "shape-root" });
  _reconcileShapeRoot(root, page, selIds, cullBox);
  _shapeRootCache = { sig, node: root };
  _appendRenderNode(root);
}

// ドラッグ中の差分更新: 動いた図形のノードだけを作り直して差し替える。
// 全再描画(_doRender)を介さないため、図形数に比例するコストを避けられる。
// 前回フルレンダーで作った #shape-root（キャッシュ）を直接編集し、
// sig を無効化して次のフルレンダー（ドラッグ終了時）で作り直させる。
function _canLiveTransformSelectionHandles(ids, options = {}) {
  return (
    ids?.length > 0 &&
    Number.isFinite(options.dxPaper) &&
    Number.isFinite(options.dyPaper) &&
    typeof _bezierEditId !== "undefined" &&
    !_bezierEditId &&
    typeof _vertexEditId !== "undefined" &&
    !_vertexEditId
  );
}

function _translateSelectionHandles(dxPaper, dyPaper) {
  const handles = _vp?.querySelector("#selection-root #sel-handles");
  if (!handles) return false;
  let base = handles.getAttribute("data-drag-base");
  if (base == null) {
    base = handles.getAttribute("transform") || "";
    handles.setAttribute("data-drag-base", base);
  }
  const tr = `translate(${dxPaper},${dyPaper})`;
  handles.setAttribute("transform", base ? `${tr} ${base}` : tr);
  return true;
}

function liveUpdateShapes(ids, options = {}) {
  const root = _shapeRootCache && _shapeRootCache.node;
  if (!root || !root.isConnected) {
    render();
    return;
  }
  const page = getCurrentPage();
  const scale = page.scale;
  const selIds = getState().selectedShapeIds;
  for (const id of ids) {
    const old = root.querySelector(`[data-id="${_cssEsc(id)}"]`);
    const res = findShapeById(id);
    if (!res) {
      if (old) old.remove();
      continue;
    }
    const sig = _shapeSig(res.shape, scale);
    if (old && _patchSimpleShapeNode(old, res.shape, scale)) {
      old.setAttribute("data-sig", sig);
    } else if (old) {
      const fresh = renderShape(res.shape, scale, selIds);
      if (fresh) {
        fresh.setAttribute("data-sig", sig);
        old.replaceWith(fresh);
      } else {
        old.remove();
      }
    } else {
      render(); // ノードが見つからない異常時は安全側でフルレンダー
      return;
    }
  }
  // 変更を反映済みだが座標は変わったので、次のフルレンダーで作り直させる
  if (_shapeRootCache) _shapeRootCache.sig = null;
  // 移動ドラッグ中は、選択ハンドル全体も transform だけで追従させる。
  if (_canLiveTransformSelectionHandles(ids, options)) {
    if (_translateSelectionHandles(options.dxPaper, options.dyPaper)) return;
  }
  // それ以外は selection-root だけを差し替える。
  if (selIds.length > 0) {
    _replaceRenderRoot("selection-root", () =>
      renderSelectionHandles(selIds, page, getState().zoom),
    );
  } else {
    _clearRenderRoot("selection-root");
  }
}

// 選択だけが変わったときは、全体 render の次フレームを待たずに選択枠だけを
// 同期更新する。多穴 Boolean path をクリックした際の「図形は反応したのに青い枠が
// 一拍遅れて出る」感覚をなくし、shape-root や 3D シーンには触れない。
function renderSelectionNow() {
  if (!_vp) return false;
  const state = getState();
  const page = getCurrentPage();
  if (!state.selectedShapeIds.length) {
    _clearRenderRoot("selection-root");
    return true;
  }
  _replaceRenderRoot("selection-root", () =>
    renderSelectionHandles(state.selectedShapeIds, page, state.zoom),
  );
  return true;
}

// ── ドラッグ中のライブ移動（transform のみ・DOM 非再生成）──────────
// グループのように子の多い図形を毎フレーム renderShape で作り直すと重い
// （renderShape(group) が全子要素を再生成する）。代わりに既存ノードへ
// translate を被せるだけにして 1 フレーム O(1) にする。実座標への確定は
// mouseup 時に一度だけ行う（interaction.js）。
function liveDragByTransform(ids, dxPaper, dyPaper) {
  const root = _shapeRootCache && _shapeRootCache.node;
  if (!root || !root.isConnected) return false;
  const tr = `translate(${dxPaper},${dyPaper})`;
  const apply = (node) => {
    // ノード本来の transform（回転・反転）を一度だけ退避し、その外側に
    // translate を被せる（合成順: translate → 既存）。
    let base = node.getAttribute("data-drag-base");
    if (base == null) {
      base = node.getAttribute("transform") || "";
      node.setAttribute("data-drag-base", base);
    }
    node.setAttribute("transform", base ? `${tr} ${base}` : tr);
  };
  const dimRoot = _vp.querySelector("#dimension-root");
  for (const id of ids) {
    const sel = `[data-id="${_cssEsc(id)}"]`;
    const node =
      root.querySelector(sel) || (dimRoot && dimRoot.querySelector(sel));
    if (!node) return false; // ノード未生成 → 呼び出し側で従来パスにフォールバック
    _setComplexPathLivePreview(node, true);
    apply(node);
  }
  // 選択ハンドルも同じ変位で追従（ドラッグ開始時に一度だけ描かれている）
  const handles = _vp.querySelector("#sel-handles");
  if (handles) apply(handles);
  return true;
}

// ライブドラッグの transform を消して本来の transform に戻す。
// （複製開始など、確定前に DOM を素の状態へ戻したいときに使う）
function clearLiveDragTransforms() {
  if (!_vp) return;
  for (const node of _vp.querySelectorAll("[data-drag-base]")) {
    const base = node.getAttribute("data-drag-base");
    if (base) node.setAttribute("transform", base);
    else node.removeAttribute("transform");
    node.removeAttribute("data-drag-base");
    _setComplexPathLivePreview(node, false);
  }
}

// 多頂点 path は transform だけでも Chromium が輪郭を再ラスタライズし、
// 移動がカクつく。操作中だけ既存の軽量 hit proxy を同じ色で表示し、確定時に
// 通常の表示用 path へ戻す。ドキュメントの正確な輪郭データには触れない。
function _setComplexPathLivePreview(node, active) {
  const exact = node?.querySelector?.('[data-complex-display-path="true"]');
  const proxy = node?.querySelector?.('[data-hit-proxy="simplified-path"]');
  if (!exact || !proxy) return false;
  if (active) {
    exact.setAttribute("visibility", "hidden");
    proxy.setAttribute("vector-effect", "none");
    proxy.setAttribute("fill", proxy.getAttribute("data-preview-fill") || "none");
    proxy.setAttribute(
      "stroke",
      proxy.getAttribute("data-preview-stroke") || "none",
    );
    proxy.setAttribute(
      "stroke-width",
      proxy.getAttribute("data-preview-stroke-width") || "0",
    );
  } else {
    exact.removeAttribute("visibility");
    proxy.setAttribute("vector-effect", "non-scaling-stroke");
    proxy.setAttribute("fill", "transparent");
    proxy.setAttribute("stroke", "transparent");
    proxy.setAttribute("stroke-width", String(COMPLEX_PATH_HIT_STROKE_PX));
  }
  return true;
}

function liveResizePathByTransform(id, txPaper, tyPaper, scaleX, scaleY) {
  const root = _shapeRootCache && _shapeRootCache.node;
  if (!root || !root.isConnected) return false;
  const node = root.querySelector(`[data-id="${_cssEsc(id)}"]`);
  if (!node || !_setComplexPathLivePreview(node, true)) return false;
  if (!node.hasAttribute("data-resize-base")) {
    node.setAttribute("data-resize-base", node.getAttribute("transform") || "");
  }
  const base = node.getAttribute("data-resize-base");
  const tr = `translate(${txPaper},${tyPaper}) scale(${scaleX},${scaleY})`;
  node.setAttribute("transform", base ? `${tr} ${base}` : tr);

  const handles = _vp.querySelector("#sel-handles");
  if (handles) {
    if (!handles.hasAttribute("data-resize-base")) {
      handles.setAttribute(
        "data-resize-base",
        handles.getAttribute("transform") || "",
      );
    }
    const handlesBase = handles.getAttribute("data-resize-base");
    handles.setAttribute("transform", handlesBase ? `${tr} ${handlesBase}` : tr);
  }
  return true;
}

function clearLiveResizeTransforms() {
  if (!_vp) return;
  for (const node of _vp.querySelectorAll("[data-resize-base]")) {
    const base = node.getAttribute("data-resize-base");
    if (base) node.setAttribute("transform", base);
    else node.removeAttribute("transform");
    node.removeAttribute("data-resize-base");
    _setComplexPathLivePreview(node, false);
  }
}

// 鉛筆の点列（real units）を滑らかな SVG path d（用紙座標）へ。
// Catmull-Rom スプラインを 3 次ベジェに変換して、雑なメモ線でも角張らないようにする。
function pencilPathToD(points, scale) {
  if (!points || points.length === 0) return "";
  const p = points.map((pt) => [
    realToPaper(pt.x, scale),
    realToPaper(pt.y, scale),
  ]);
  if (p.length === 1) {
    // 単一点はドット（同じ点への極小線分）として描く
    const [x, y] = p[0];
    return `M ${x} ${y} L ${x + 0.01} ${y}`;
  }
  if (p.length === 2) {
    return `M ${p[0][0]} ${p[0][1]} L ${p[1][0]} ${p[1][1]}`;
  }
  let d = `M ${p[0][0]} ${p[0][1]}`;
  for (let i = 0; i < p.length - 1; i++) {
    const p0 = p[i - 1] || p[i];
    const p1 = p[i];
    const p2 = p[i + 1];
    const p3 = p[i + 2] || p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C ${c1x} ${c1y} ${c2x} ${c2y} ${p2[0]} ${p2[1]}`;
  }
  return d;
}

// 図形単位の不透明度（Design Mode の「不透明度」）。画像は子 <image> 側で持つので対象外
function _shapeGroupOpacity(shape) {
  if (shape.type === "image") return null;
  const o = Number(shape.opacity);
  if (!Number.isFinite(o) || o >= 1) return null;
  return String(Math.max(0, o));
}

function renderShape(shape, scale, selIds, options = {}) {
  const sw = resolveStrokeWidthMm(shape.strokeWidth);
  const stroke = shape.stroke || "#1a1a2e";
  const fill = shape.fill || "none";
  const isGhost = Boolean(shape.ghost);
  const ghostDash = isGhost ? `${sw * 4} ${sw * 3}` : null;
  // User line style (dashed/dotted/dashdot). For non-line shapes it rides on the
  // group so every child inherits it; lines fold it into their own dash chain.
  const userDash = lineStyleDashArray(shape.strokeStyle, sw);

  const gAttrs = {
    "data-id": shape.id,
    "data-type": shape.type,
    cursor: "default",
  };
  if (isGhost) {
    gAttrs.opacity = "0.55";
    gAttrs["data-ghost"] = "true";
  } else {
    const groupOpacity = _shapeGroupOpacity(shape);
    if (groupOpacity) gAttrs.opacity = groupOpacity;
  }
  // テキストは子 path / foreignObject が個別に色を持つ。g の fill=none 継承を避ける
  if (shape.type !== "text") {
    gAttrs.fill = fill;
    gAttrs.stroke = stroke;
  }
  // Non-line shapes inherit the user dash from the group (per-element ghost/role
  // dashes still override it where set). Lines handle dash on their own element.
  if (shape.type !== "line" && !isGhost && userDash) {
    gAttrs["stroke-dasharray"] = userDash;
  }
  const g = se("g", gAttrs);

  if (shape.type === "line") {
    const x1 = realToPaper(shape.x1, scale),
      y1 = realToPaper(shape.y1, scale);
    const x2 = realToPaper(shape.x2, scale),
      y2 = realToPaper(shape.y2, scale);
    const cap = shape.strokeLinecap || "butt";
    // ghost は role より優先（digitize プレビュー）
    const roleStyle = isGhost ? null : lineRoleStyle(shape.role, sw);
    const dash = ghostDash || userDash || roleStyle?.dash || null;
    if (roleStyle?.opacity && !isGhost)
      g.setAttribute("opacity", roleStyle.opacity);
    g.appendChild(
      se("line", {
        x1,
        y1,
        x2,
        y2,
        stroke: "transparent",
        "stroke-width": Math.max(sw + 3, 4),
        "stroke-linecap": cap,
        "pointer-events": "stroke",
      }),
    );
    g.appendChild(
      se("line", {
        x1,
        y1,
        x2,
        y2,
        stroke,
        "stroke-width": sw,
        "stroke-linecap": cap,
        "pointer-events": "none",
        ...(dash ? { "stroke-dasharray": dash } : {}),
      }),
    );
  } else if (shape.type === "rect") {
    const rtp2 = (v) => realToPaper(v, scale);
    if (shape.rxMode === "individual") {
      const x = rtp2(shape.x),
        y = rtp2(shape.y),
        w = rtp2(shape.width),
        h = rtp2(shape.height);
      // 角丸は真円弧で描く（以前は Q 2次ベジェで近似しており、ブール演算・3D・DXF が
      // 使う roundedRectToRing の円弧と最大 ~6% 半径ぶんズレて「結合で変形」して見えた）。
      // 半径の上限も roundedRectToRing と同じく min(w, h) / 2。
      const rMax = Math.min(Math.abs(w), Math.abs(h)) / 2;
      const cr = (v) => Math.max(0, Math.min(rtp2(v ?? 0), rMax));
      const tl = cr(shape.rxTL),
        tr = cr(shape.rxTR),
        br = cr(shape.rxBR),
        bl = cr(shape.rxBL);
      const arc = (r, ex, ey) => (r > 0 ? ` A ${r},${r} 0 0 1 ${ex},${ey}` : "");
      const d =
        `M ${x + tl},${y} L ${x + w - tr},${y}` +
        arc(tr, x + w, y + tr) +
        ` L ${x + w},${y + h - br}` +
        arc(br, x + w - br, y + h) +
        ` L ${x + bl},${y + h}` +
        arc(bl, x, y + h - bl) +
        ` L ${x},${y + tl}` +
        arc(tl, x + tl, y) +
        " Z";
      g.appendChild(
        se("path", {
          d,
          stroke,
          "stroke-width": sw,
          fill,
          "pointer-events": "all",
          ...(ghostDash ? { "stroke-dasharray": ghostDash } : {}),
        }),
      );
    } else {
      const rectAttrs = {
        x: rtp2(shape.x),
        y: rtp2(shape.y),
        width: rtp2(shape.width),
        height: rtp2(shape.height),
        stroke,
        "stroke-width": sw,
        fill,
        "pointer-events": "all",
      };
      if (shape.rx) rectAttrs.rx = rtp2(shape.rx);
      if (ghostDash) rectAttrs["stroke-dasharray"] = ghostDash;
      g.appendChild(se("rect", rectAttrs));
    }
  } else if (shape.type === "image") {
    g.appendChild(
      se("image", {
        href: shape.dataUrl,
        x: realToPaper(shape.x, scale),
        y: realToPaper(shape.y, scale),
        width: realToPaper(shape.width, scale),
        height: realToPaper(shape.height, scale),
        opacity: shape.opacity ?? 1,
        preserveAspectRatio: "none",
        "pointer-events": "all",
      }),
    );
  } else if (shape.type === "circle") {
    g.appendChild(
      se("circle", {
        cx: realToPaper(shape.cx, scale),
        cy: realToPaper(shape.cy, scale),
        r: realToPaper(shape.r, scale),
        stroke,
        "stroke-width": sw,
        fill,
        "pointer-events": "all",
        ...(ghostDash ? { "stroke-dasharray": ghostDash } : {}),
      }),
    );
  } else if (shape.type === "ellipse") {
    g.appendChild(
      se("ellipse", {
        cx: realToPaper(shape.cx, scale),
        cy: realToPaper(shape.cy, scale),
        rx: realToPaper(shape.rx, scale),
        ry: realToPaper(shape.ry, scale),
        stroke,
        "stroke-width": sw,
        fill,
        "pointer-events": "all",
      }),
    );
  } else if (shape.type === "text") {
    const layoutBox = getTextLayoutBoxPaper(shape, scale);
    // Text is an editable document element, so let the browser rasterize the
    // font directly. Building a compound path from glyph contours can corrupt
    // overlapping Japanese strokes and produces the checkerboard-like holes
    // seen in characters such as 「内」.
    const fo = se("foreignObject", {
      x: layoutBox.x,
      y: layoutBox.y,
      width: layoutBox.w,
      height: layoutBox.h,
      overflow: "visible",
      "pointer-events": "none",
    });
    const div = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "div",
    );
    div.className = "millrect-text-shape";
    applyTextShapeElementStyle(div, shape);
    applyTextShapeInset(
      div,
      measureTextLayoutDom(shape, textPaperWidth(shape, scale)),
    );
    div.style.pointerEvents = "none";
    div.style.userSelect = "none";
    div.textContent = shape.text || "";
    fo.appendChild(div);
    g.appendChild(fo);

    g.appendChild(
      se("rect", {
        x: layoutBox.x,
        y: layoutBox.y,
        width: layoutBox.w,
        height: layoutBox.h,
        fill: "transparent",
        stroke: "none",
        "pointer-events": "all",
      }),
    );
  } else if (shape.type === "rawpath") {
    // Text-outline compound path: d is in paper units at (0,0), shifted by real anchor
    const ox = realToPaper(shape.x, scale);
    const oy = realToPaper(shape.y, scale);
    g.appendChild(
      se("path", {
        d: shape.d,
        transform: `translate(${ox},${oy})`,
        fill: shape.fill || stroke,
        "fill-rule": "evenodd",
        stroke: "none",
        "pointer-events": "all",
      }),
    );
  } else if (shape.type === "path") {
    const interactionGeometry =
      options.interactive !== false &&
      typeof getPathInteractionGeometry === "function"
        ? getPathInteractionGeometry(shape, scale)
        : null;
    const vertexCount =
      interactionGeometry?.canonicalVertexCount ||
      shape.contours.reduce(
        (sum, polygon) =>
          sum + polygon.reduce((ringSum, ring) => ringSum + ring.length, 0),
        0,
      );
    // 円を 1 個くり抜くだけでも polygon-clipping の結果は約 130 頂点になる。
    // 512 頂点まで正確な SVG hit-test を使うと、最も一般的な減算直後から
    // pointermove / click が重くなるため、通常の Boolean 円弧も軽量プロキシへ回す。
    const complexHitPath = options.interactive !== false && vertexCount > 96;
    // 保存・演算用 contours は一切変更しない。通常表示とヒット判定は同じ
    // キャッシュ済み interaction geometry を使う。export は interactive:false
    // のため、常に元の全頂点から正確な path を生成する。
    const displayPaperRings = complexHitPath
      ? interactionGeometry?.displayPaperRings || []
      : shape.contours.flatMap((polygon) =>
          polygon
            .filter((ring) => ring.length)
            .map((ring) =>
              ring.map(([x, y]) => [realToPaper(x, scale), realToPaper(y, scale)]),
            ),
        );
    const d = displayPaperRings
      .map(
        (ring) =>
          `M ${ring.map(([x, y]) => `${x},${y}`).join(" L ")} Z`,
      )
      .join(" ");
    g.appendChild(
      se("path", {
        d: d.trim(),
        stroke,
        "stroke-width": sw,
        fill,
        "fill-rule": shape.fillRule || "evenodd",
        ...(complexHitPath ? { "data-complex-display-path": "true" } : {}),
        // 巨大な Boolean path を直接 hit-test させると、Chromium が
        // mousemove ごとに全輪郭の point-in-path を評価してしまう。
        "pointer-events": complexHitPath ? "none" : "all",
      }),
    );
    if (complexHitPath && displayPaperRings.length) {
      // 見た目とクリック判定で同じ軽量輪郭を共有し、透明 path が判定を担当する。
      // evenodd を揃えるため穴や輪郭間の隙間でも誤選択しない。
      g.appendChild(
        se("path", {
          d,
          fill: "transparent",
          stroke: "transparent",
          "stroke-width": COMPLEX_PATH_HIT_STROKE_PX,
          "vector-effect": "non-scaling-stroke",
          "fill-rule": shape.fillRule || "evenodd",
          // 塗り無しの path に "all" を使うと透明な内部までヒットしてしまい、
          // interaction.js が正確な全輪郭を再走査する必要が生じる。線だけなら
          // 簡略化した stroke 自体を当たり判定に使える。
          "pointer-events": fill === "none" ? "stroke" : "all",
          "data-hit-proxy": "simplified-path",
          "data-preview-fill": fill,
          "data-preview-stroke": stroke,
          "data-preview-stroke-width": sw,
        }),
      );
    }
  } else if (shape.type === "bezier") {
    const d = bezierPathToD(shape.nodes, shape.closed, scale);
    if (d) {
      g.appendChild(
        se("path", {
          d,
          stroke,
          "stroke-width": sw,
          fill,
          "fill-rule": "evenodd",
          "pointer-events": "all",
        }),
      );
    }
  } else if (shape.type === "pencil") {
    const d = pencilPathToD(shape.points, scale);
    if (d) {
      const pw = Number(shape.penWidth) || 1.0;
      // 太い透明ストロークで掴みやすくする（細いメモ線でも選択できる）
      g.appendChild(
        se("path", {
          d,
          stroke: "transparent",
          "stroke-width": Math.max(pw + 2, 4),
          fill: "none",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          "pointer-events": "stroke",
        }),
      );
      g.appendChild(
        se("path", {
          d,
          stroke,
          "stroke-width": pw,
          fill: "none",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          "pointer-events": "none",
          ...(ghostDash ? { "stroke-dasharray": ghostDash } : {}),
        }),
      );
    }
  } else if (shape.type === "dimension") {
    return renderDimensionSVG(shape, scale);
  } else if (shape.type === "group") {
    for (const child of shape.children) {
      const cel = renderShape(child, scale, [], options);
      if (cel) g.appendChild(cel);
    }
  }

  if (shape.rotation) {
    const pivot =
      shape.type === "group"
        ? getGroupLocalPivotPaper(shape, scale)
        : getShapeLocalPivotPaper(shape, scale);
    if (pivot) {
      g.setAttribute(
        "transform",
        `rotate(${shape.rotation},${pivot.x},${pivot.y})`,
      );
    }
  }

  if (shape.flipH || shape.flipV) {
    const pivot =
      shape.type === "group"
        ? getGroupLocalPivotPaper(shape, scale)
        : getShapeLocalPivotPaper(shape, scale);
    if (pivot) {
      const cx = pivot.x;
      const cy = pivot.y;
      const sx = shape.flipH ? -1 : 1;
      const sy = shape.flipV ? -1 : 1;
      const existing = g.getAttribute("transform") || "";
      const flip = `scale(${sx},${sy})`;
      g.setAttribute(
        "transform",
        `translate(${cx},${cy}) ${flip} translate(${-cx},${-cy})${existing ? " " + existing : ""}`,
      );
    }
  }

  return g;
}

function getShapeLocalPivotPaper(shape, scale) {
  const sample = sampleShapePointsReal(shape);
  if (!sample.length) return null;
  const paper = sample.map(([x, y]) => [
    realToPaper(x, scale),
    realToPaper(y, scale),
  ]);
  const bb = aabbFromPoints(paper);
  if (!bb) return null;
  return { x: bb.x + bb.w / 2, y: bb.y + bb.h / 2 };
}

function getGroupLocalPivotPaper(shape, scale, ancestorGroups = []) {
  if (!ancestorGroups.length) {
    const bb = getShapeLocalBBoxPaper(shape, scale);
    return bb ? { x: bb.x + bb.w / 2, y: bb.y + bb.h / 2 } : null;
  }
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const child of shape.children || []) {
    const bb = getShapeBBox(child, scale, ancestorGroups);
    if (!bb) continue;
    if (bb.x < minX) minX = bb.x;
    if (bb.y < minY) minY = bb.y;
    if (bb.x + bb.w > maxX) maxX = bb.x + bb.w;
    if (bb.y + bb.h > maxY) maxY = bb.y + bb.h;
  }
  if (!isFinite(minX)) return null;
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
}

function getShapeBBox(shape, scale, ancestorGroups) {
  if (
    ancestorGroups === undefined &&
    shape?.type !== "group" &&
    shape?.id &&
    typeof findAncestorGroups === "function"
  ) {
    ancestorGroups = findAncestorGroups(shape.id);
  }
  ancestorGroups = ancestorGroups || [];

  if (shape.type === "group") {
    return _getCachedShapeBBox(shape, scale, ancestorGroups, "world", () => {
      const pts = collectWorldPointsReal(shape, ancestorGroups);
      if (!pts.length) return null;
      const paperPts = pts.map(([x, y]) => [
        realToPaper(x, scale),
        realToPaper(y, scale),
      ]);
      const bb = aabbFromPoints(paperPts);
      if (!bb) return null;
      return { x: bb.x, y: bb.y, w: bb.w, h: bb.h };
    });
  }

  const hasTransform =
    hasVisualTransform(shape) ||
    ancestorGroups.some((g) => hasVisualTransform(g));

  // Boolean path は数万頂点になる。sampleShapePointsReal() は全頂点を新しい
  // 配列へ複製するため、キャッシュを見る前に呼ぶと選択・プロパティ更新のたびに
  // O(頂点数) の走査と確保が発生してしまう。変換なし path は先にキャッシュへ
  // 到達させ、2回目以降を本当に O(1) にする。
  if (!hasTransform && shape.type === "path") {
    return _getCachedShapeBBox(shape, scale, ancestorGroups, "world", () =>
      _getShapeBBoxLegacy(shape, scale),
    );
  }

  const sample = sampleShapePointsReal(shape);
  if (!sample.length) return _getShapeBBoxLegacy(shape, scale);

  if (!hasTransform) {
    return _getShapeBBoxLegacy(shape, scale);
  }

  const paperPts = sample.map(([x, y]) => {
    const [rx, ry] = applyWorldTransformReal(x, y, shape, ancestorGroups);
    return [realToPaper(rx, scale), realToPaper(ry, scale)];
  });
  const bb = aabbFromPoints(paperPts);
  if (!bb) return null;
  return { x: bb.x, y: bb.y, w: bb.w, h: bb.h };
}

function _getShapeBBoxLegacy(shape, scale) {
  if (shape.type === "line") {
    const x1 = realToPaper(shape.x1, scale),
      y1 = realToPaper(shape.y1, scale);
    const x2 = realToPaper(shape.x2, scale),
      y2 = realToPaper(shape.y2, scale);
    return {
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      w: Math.abs(x2 - x1),
      h: Math.abs(y2 - y1),
    };
  } else if (shape.type === "rawpath") {
    return {
      x: realToPaper(shape.bx ?? shape.x, scale),
      y: realToPaper(shape.by ?? shape.y, scale),
      w: realToPaper(shape.bw ?? 100, scale),
      h: realToPaper(shape.bh ?? 20, scale),
    };
  } else if (shape.type === "rect") {
    return {
      x: realToPaper(shape.x, scale),
      y: realToPaper(shape.y, scale),
      w: realToPaper(shape.width, scale),
      h: realToPaper(shape.height, scale),
    };
  } else if (shape.type === "image") {
    return {
      x: realToPaper(shape.x, scale),
      y: realToPaper(shape.y, scale),
      w: realToPaper(shape.width, scale),
      h: realToPaper(shape.height, scale),
    };
  } else if (shape.type === "circle") {
    const r = realToPaper(shape.r, scale);
    return {
      x: realToPaper(shape.cx, scale) - r,
      y: realToPaper(shape.cy, scale) - r,
      w: r * 2,
      h: r * 2,
    };
  } else if (shape.type === "ellipse") {
    const rx = realToPaper(shape.rx, scale);
    const ry = realToPaper(shape.ry, scale);
    return {
      x: realToPaper(shape.cx, scale) - rx,
      y: realToPaper(shape.cy, scale) - ry,
      w: rx * 2,
      h: ry * 2,
    };
  } else if (shape.type === "text") {
    return getTextLayoutBoxPaper(shape, scale);
  } else if (shape.type === "bezier") {
    return bezierBBox(shape, scale);
  } else if (shape.type === "path") {
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const polygon of shape.contours) {
      for (const ring of polygon) {
        for (const [x, y] of ring) {
          const px = realToPaper(x, scale),
            py = realToPaper(y, scale);
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
        }
      }
    }
    if (!isFinite(minX)) return null;
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  } else if (shape.type === "pencil") {
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const pt of shape.points || []) {
      const px = realToPaper(pt.x, scale),
        py = realToPaper(pt.y, scale);
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    if (!isFinite(minX)) return null;
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  } else if (shape.type === "dimension") {
    if (shape.dimensionType === "radius") {
      const points = [shape.center, shape.to].filter(Boolean).map((p) => ({ x: realToPaper(p.x, scale), y: realToPaper(p.y, scale) }));
      if (!points.length) return null;
      const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
      const pad = 5;
      return { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, w: Math.max(...xs) - Math.min(...xs) + pad * 2, h: Math.max(...ys) - Math.min(...ys) + pad * 2 };
    }
    const fx = realToPaper(shape.from.x, scale),
      fy = realToPaper(shape.from.y, scale);
    const tx = realToPaper(shape.to.x, scale),
      ty = realToPaper(shape.to.y, scale);
    const offP = realToPaper(shape.offset || 0, scale);
    const pad = 5;
    let bx1, by1, bx2, by2;
    if (shape.dimensionType === "vertical") {
      const dimX = fx + offP;
      bx1 = dimX - pad;
      bx2 = dimX + pad;
      by1 = Math.min(fy, ty) - pad;
      by2 = Math.max(fy, ty) + pad;
    } else {
      const dimY = fy + offP;
      bx1 = Math.min(fx, tx) - pad;
      bx2 = Math.max(fx, tx) + pad;
      by1 = dimY - pad;
      by2 = dimY + pad;
    }
    return {
      x: bx1,
      y: by1,
      w: Math.max(1, bx2 - bx1),
      h: Math.max(1, by2 - by1),
    };
  }
  return null;
}

const HANDLE_CURSORS = [
  "nwse-resize",
  "ns-resize",
  "nesw-resize",
  "ew-resize",
  "nwse-resize",
  "ns-resize",
  "nesw-resize",
  "ew-resize",
];

// 回転ドラッグ用カーソル（Figma 風の円弧矢印）
const ROTATE_CURSOR = (() => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 22 22">' +
    '<path d="M5 11a6 6 0 1 1 2.4 4.8" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round"/>' +
    '<path d="M5 11a6 6 0 1 1 2.4 4.8" fill="none" stroke="#1f2937" stroke-width="2.4" stroke-linecap="round"/>' +
    '<path d="M9.6 13.4 6.4 18.4 4.4 13.2z" fill="#1f2937" stroke="#fff" stroke-width="1"/>' +
    "</svg>";
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 11 11, alias`;
})();

const _shapeBBoxCache = new Map();
let _shapeBBoxCacheDocVersion = -1;

function _shapeBBoxCacheKey(shape, scale, ancestorGroups = [], kind = "world") {
  if (!shape?.id) return null;
  const sc = scale ? `${scale.numerator}/${scale.denominator}` : "1/1";
  const rv =
    typeof getShapeRenderVersion === "function"
      ? getShapeRenderVersion(shape.id)
      : 0;
  const av = ancestorGroups
    .map((g) => {
      const gv =
        typeof getShapeRenderVersion === "function"
          ? getShapeRenderVersion(g.id)
          : 0;
      return `${g.id}:${gv}`;
    })
    .join("/");
  return `${kind}|${shape.id}|${rv}|${sc}|${av}`;
}

function _getCachedShapeBBox(shape, scale, ancestorGroups, kind, compute) {
  const docv =
    typeof getDocumentRenderVersion === "function"
      ? getDocumentRenderVersion()
      : -1;
  if (docv !== _shapeBBoxCacheDocVersion) {
    _shapeBBoxCache.clear();
    _shapeBBoxCacheDocVersion = docv;
  }
  const key = _shapeBBoxCacheKey(shape, scale, ancestorGroups, kind);
  if (!key) return compute();
  // ID + render version だけをキーにすると、dirty 通知なしに座標が変わった場合
  // （頂点ドラッグの in-place 更新、別ページの同一 ID 図形など）に古い bbox を返し、
  // 選択枠だけが図形からズレる。図形オブジェクトと path の contours 配列の参照も
  // 一致したときだけヒットさせる（座標変更は contours を新しい配列へ置き換える）。
  const hit = _shapeBBoxCache.get(key);
  if (hit && hit.shape === shape && hit.contours === shape.contours) return hit.bb;
  const bb = compute();
  if (bb) _shapeBBoxCache.set(key, { bb, shape, contours: shape.contours });
  return bb;
}

// 変換前のローカル bbox（paper 座標）。回転中の選択枠は
// ローカル bbox を描いて transform で追従させる（getShapeBBox はワールド AABB を返すため不可）
function getShapeLocalBBoxPaper(shape, scale) {
  if (shape.type === "group") {
    return _getCachedShapeBBox(shape, scale, [], "local", () => {
      // getGroupLocalPivotPaper と同じ規約: 子の変換のみ適用した点群の AABB
      const pts = [];
      for (const child of shape.children || []) {
        pts.push(...collectWorldPointsReal(child, []));
      }
      return aabbFromPoints(
        pts.map(([x, y]) => [realToPaper(x, scale), realToPaper(y, scale)]),
      );
    });
  }
  if (shape.type === "path") {
    return _getCachedShapeBBox(shape, scale, [], "local", () =>
      _getShapeBBoxLegacy(shape, scale),
    );
  }
  return _getShapeBBoxLegacy(shape, scale);
}

// 図形の rotation / flip と同じ変換を選択枠グループへ適用するための transform 文字列
// （renderShape と同じ合成順: rotate → flip）
function buildSelectionTransform(shape, scale) {
  if (typeof hasVisualTransform !== "function" || !hasVisualTransform(shape))
    return "";
  const pivot =
    shape.type === "group"
      ? getGroupLocalPivotPaper(shape, scale)
      : getShapeLocalPivotPaper(shape, scale);
  if (!pivot) return "";
  let t = "";
  if (shape.rotation && shape.rotation % 360 !== 0) {
    t = `rotate(${shape.rotation},${pivot.x},${pivot.y})`;
  }
  if (shape.flipH || shape.flipV) {
    const sx = shape.flipH ? -1 : 1;
    const sy = shape.flipV ? -1 : 1;
    t = `translate(${pivot.x},${pivot.y}) scale(${sx},${sy}) translate(${-pivot.x},${-pivot.y})${t ? " " + t : ""}`;
  }
  return t;
}

function formatMmBadge(v) {
  // サイドナビの数値欄と同じ規則（小数第2位まで・末尾ゼロ除去）を使う。
  // renderer.js は ui.js より先に読み込まれるが、実際の描画時には fmtNum が
  // 定義済み。単体利用時だけ同じ実装のフォールバックを使う。
  if (typeof fmtNum === "function") return fmtNum(v);
  const n = Number(v);
  if (!Number.isFinite(n)) return "0";
  return String(parseFloat(n.toFixed(2)));
}

function appendSelectionSizeBadge(g, bb, zoom, scale, labelBB) {
  const sizeBB = labelBB || bb;
  const wMM = paperDistToMM(sizeBB.w, scale);
  const hMM = paperDistToMM(sizeBB.h, scale);
  const label = `${formatMmBadge(wMM)} × ${formatMmBadge(hMM)}`;
  const fontSize = 11 / zoom;
  const padX = 6 / zoom;
  const padY = 3 / zoom;
  const gap = 8 / zoom;
  const textW = label.length * fontSize * 0.58;
  const badgeW = textW + padX * 2;
  const badgeH = fontSize + padY * 2;
  const cx = bb.x + bb.w / 2;
  const badgeX = cx - badgeW / 2;
  const badgeY = bb.y + bb.h + gap;

  const badge = se("g", {
    class: "sel-size-badge",
    "pointer-events": "none",
    style: "user-select:none;-webkit-user-select:none",
  });
  badge.appendChild(
    se("rect", {
      x: badgeX,
      y: badgeY,
      width: badgeW,
      height: badgeH,
      rx: badgeH / 2,
      fill: "#2563eb",
      "pointer-events": "none",
    }),
  );
  const txt = se("text", {
    x: cx,
    y: badgeY + badgeH * 0.72,
    "text-anchor": "middle",
    fill: "#fff",
    "font-size": fontSize,
    "font-family": DEFAULT_TEXT_FONT_FAMILY,
    "pointer-events": "none",
    style: "user-select:none;-webkit-user-select:none",
  });
  txt.textContent = label;
  badge.appendChild(txt);
  g.appendChild(badge);
}

function appendShapeSelectionOutline(g, shape, page, zoom, hover = false, ancestors = []) {
  if (shape.type === "group") {
    for (const child of shape.children || []) appendShapeSelectionOutline(g, child, page, zoom, hover, [...ancestors, shape]);
    return;
  }
  const outline = _worldOutlineForShape(shape, ancestors, page.scale);
  if (!outline) return;
  const d = outline.rings.map(ring => ring.map(([x,y], i) =>
    `${i ? "L" : "M"}${realToPaper(x, page.scale)},${realToPaper(y, page.scale)}`).join(" ") + (outline.closed ? " Z" : "")).join(" ");
  g.appendChild(se("path", { d, fill: "none", stroke: hover ? "#93b4ff" : "#2563eb",
    "stroke-width": (hover ? 1.5 : 2) / zoom, "pointer-events": "none", class: hover ? "hover-outline" : "selected-outline" }));
}

let _hoverSelectionKey = null;
function renderHoverSelection(shape) {
  if (!_vp) return;
  const state = getState(), page = getCurrentPage();
  if (shape && state.selectedShapeIds.includes(shape.id)) shape = null;
  const key = shape ? `${shape.id}:${getShapeRenderVersion(shape.id)}:${state.zoom}` : null;
  if (key === _hoverSelectionKey && (!key || _ensureRenderRoot("hover-root").childNodes.length)) return;
  _hoverSelectionKey = key;
  _clearRenderRoot("hover-root");
  if (shape) {
    const g = se("g", { "pointer-events": "none" });
    appendShapeSelectionOutline(g, shape, page, state.zoom, true);
    _appendToRenderRoot("hover-root", g);
  }
}

function renderSelectionHandles(selIds, page, zoom) {
  const g = se("g", {
    id: "sel-handles",
    style: "user-select:none;-webkit-user-select:none",
  });
  const sw = 1 / zoom,
    hs = (8 * touchUiScale()) / zoom;
  const selected = selIds.map(id => findShapeById(id)?.shape).filter(Boolean);
  for (const shape of selected) appendShapeSelectionOutline(g, shape, page, zoom);
  if (selected.length > 1) {
    const boxes = selected.map(shape => getShapeBBox(shape, page.scale)).filter(Boolean);
    if (boxes.length) {
      const x = Math.min(...boxes.map(b => b.x)), y = Math.min(...boxes.map(b => b.y));
      const label = se("text", { x, y: y - 12 / zoom, fill: "#2563eb", "font-size": 12 / zoom,
        "font-family": DEFAULT_TEXT_FONT_FAMILY, "pointer-events": "none", class: "selection-count" });
      label.textContent = t("selection.count", { count: selected.length });
      g.appendChild(label);
    }
  }

  // Multi-select of same type → draw combined BB handles instead of per-shape handles
  if (selIds.length > 1) {
    const shapes = selIds
      .map((id) => {
        for (const layer of page.layers) {
          const s = layer.shapes.find((s) => s.id === id);
          if (s) return s;
        }
        // 寸法線も検索
        return (page.dimensions || []).find((d) => d.id === id) || null;
      })
      .filter(Boolean);
    const types = [...new Set(shapes.map((s) => s.type))];
    const multiResizable =
      types.length === 1 &&
      !shapes.some(s => hasVisualTransform(s)) &&
      !["line", "bezier", "path", "dimension", "text", "group"].includes(
        types[0],
      );
    if (multiResizable) {
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (const s of shapes) {
        const bb = getShapeBBox(s, page.scale);
        if (!bb) continue;
        if (bb.x < minX) minX = bb.x;
        if (bb.y < minY) minY = bb.y;
        if (bb.x + bb.w > maxX) maxX = bb.x + bb.w;
        if (bb.y + bb.h > maxY) maxY = bb.y + bb.h;
      }
      // selection outline per shape
      for (const s of shapes) {
        const bb = getShapeBBox(s, page.scale);
        if (!bb) continue;
        g.appendChild(
          se("rect", {
            x: bb.x - 1 / zoom,
            y: bb.y - 1 / zoom,
            width: bb.w + 2 / zoom,
            height: bb.h + 2 / zoom,
            fill: "none",
            stroke: "#2563eb",
            "stroke-width": sw,
            "stroke-dasharray": `${4 / zoom} ${2 / zoom}`,
            "pointer-events": "none",
          }),
        );
      }
      // combined BB handles
      const cx = (minX + maxX) / 2,
        cy = (minY + maxY) / 2;
      const pts = [
        [minX, minY],
        [cx, minY],
        [maxX, minY],
        [maxX, cy],
        [maxX, maxY],
        [cx, maxY],
        [minX, maxY],
        [minX, cy],
      ];
      g.appendChild(
        se("rect", {
          x: minX - 1 / zoom,
          y: minY - 1 / zoom,
          width: maxX - minX + 2 / zoom,
          height: maxY - minY + 2 / zoom,
          fill: "none",
          stroke: "#2563eb",
          "stroke-width": sw,
          "pointer-events": "none",
        }),
      );
      // 回転ホットゾーン: 合成bboxコーナーの外周（ハンドルより先に追加して下層に置く）
      const rz = hs * 3;
      for (const i of [0, 2, 4, 6]) {
        const [hx, hy] = pts[i];
        g.appendChild(
          se("rect", {
            x: hx - rz / 2,
            y: hy - rz / 2,
            width: rz,
            height: rz,
            fill: "none",
            "pointer-events": "all",
            "data-rotate-handle": i,
            "data-multi-rotate": "1",
            cursor: ROTATE_CURSOR,
          }),
        );
      }
      for (let i = 0; i < pts.length; i++) {
        const [hx, hy] = pts[i];
        g.appendChild(
          se("rect", {
            x: hx - hs / 2,
            y: hy - hs / 2,
            width: hs,
            height: hs,
            fill: "#fff",
            stroke: "#2563eb",
            "stroke-width": sw,
            "data-handle": i,
            "data-multi-resize": "1",
            cursor: HANDLE_CURSORS[i],
          }),
        );
      }
      appendSelectionSizeBadge(
        g,
        {
          x: minX,
          y: minY,
          w: maxX - minX,
          h: maxY - minY,
        },
        zoom,
        page.scale,
      );
      _appendRenderNode(g);
      return;
    }
  }

  for (const id of selIds) {
    const res = findShapeById(id);
    if (!res || res.page !== page) continue;
    const shape = res.shape;

    if (_bezierEditId === id && shape.type === "bezier") {
      renderBezierEditHandles(shape, page, zoom, g);
      continue;
    }

    if (_vertexEditId === id && shape.type === "path") {
      const vr = (4 * touchUiScale()) / zoom,
        vsw = 0.5 / zoom;
      for (const [pi, polygon] of shape.contours.entries()) {
        for (const [ri, ring] of polygon.entries()) {
          for (const [vi, [x, y]] of ring.entries()) {
            const px = realToPaper(x, page.scale),
              py = realToPaper(y, page.scale);
            g.appendChild(
              se("circle", {
                cx: px,
                cy: py,
                r: vr,
                fill: "#fff",
                stroke: "#2563eb",
                "stroke-width": vsw,
                "data-vertex": `${pi},${ri},${vi}`,
                "data-sid": id,
                cursor: "crosshair",
              }),
            );
          }
        }
      }
      continue;
    }

    // 回転・反転している図形は選択枠・ハンドルも同じ変換で追従させる
    const xform = res.isDimension
      ? ""
      : buildSelectionTransform(shape, page.scale);
    // 変換中はローカル bbox を使う（getShapeBBox はワールド AABB のため二重変換になる）
    const bb = xform
      ? getShapeLocalBBoxPaper(shape, page.scale)
      : getShapeBBox(shape, page.scale);
    if (!bb) continue;
    const sg = xform ? se("g", { transform: xform }) : g;

    sg.appendChild(
      se("rect", {
        x: bb.x - 1 / zoom,
        y: bb.y - 1 / zoom,
        width: bb.w + 2 / zoom,
        height: bb.h + 2 / zoom,
        fill: "none",
        stroke: "#2563eb",
        "stroke-width": sw,
        "stroke-dasharray": `${4 / zoom} ${2 / zoom}`,
        "pointer-events": "none",
      }),
    );
    // 寸法線は W×H のサイズバッジを出さない。寸法線は面積を持たず、
    // 計測値（自身の数字）こそが意味なので、選択枠の w×h は誤解を招く。
    if (!res.isDimension) {
      if (xform) {
        // バッジは回転させず、表示上の AABB の下端に置く（サイズ表記は図形自身の w×h）
        const wbb = getShapeBBox(shape, page.scale);
        if (wbb) appendSelectionSizeBadge(g, wbb, zoom, page.scale, bb);
      } else {
        appendSelectionSizeBadge(g, bb, zoom, page.scale);
      }
    }

    if (selIds.length > 1) {
      if (sg !== g) g.appendChild(sg);
      continue;
    }
    if (shape.type === "line") {
      const x1 = realToPaper(shape.x1, page.scale),
        y1 = realToPaper(shape.y1, page.scale);
      const x2 = realToPaper(shape.x2, page.scale),
        y2 = realToPaper(shape.y2, page.scale);
      for (const [i, hx, hy] of [
        [0, x1, y1],
        [1, x2, y2],
      ]) {
        sg.appendChild(
          se("rect", {
            x: hx - hs / 2,
            y: hy - hs / 2,
            width: hs,
            height: hs,
            fill: "#2563eb",
            stroke: "#fff",
            "stroke-width": sw,
            "data-handle": i,
            "data-sid": id,
            cursor: "crosshair",
          }),
        );
      }
    } else {
      const cx = bb.x + bb.w / 2,
        cy = bb.y + bb.h / 2;
      const pts = [
        [bb.x, bb.y],
        [cx, bb.y],
        [bb.x + bb.w, bb.y],
        [bb.x + bb.w, cy],
        [bb.x + bb.w, bb.y + bb.h],
        [cx, bb.y + bb.h],
        [bb.x, bb.y + bb.h],
        [bb.x, cy],
      ];
      // 回転ホットゾーン: コーナーハンドルの外周（ハンドルより先に追加して下層に置く）
      if (!res.isDimension) {
        const rz = hs * 3;
        for (const i of [0, 2, 4, 6]) {
          const [hx, hy] = pts[i];
          sg.appendChild(
            se("rect", {
              x: hx - rz / 2,
              y: hy - rz / 2,
              width: rz,
              height: rz,
              fill: "none",
              "pointer-events": "all",
              "data-rotate-handle": i,
              "data-sid": id,
              cursor: ROTATE_CURSOR,
            }),
          );
        }
      }
      if (shape.type === "group" && !canUniformResizeGroup(shape)) {
        if (sg !== g) g.appendChild(sg);
        continue;
      }
      // 回転表示中はリサイズカーソルの向きを 45° 単位でずらして体感方向に合わせる
      const cursorShift =
        Math.round(((((shape.rotation || 0) % 360) + 360) % 360) / 45) % 8;
      for (let i = 0; i < pts.length; i++) {
        if (shape.type === "group" && i % 2) continue;
        const [hx, hy] = pts[i];
        sg.appendChild(
          se("rect", {
            x: hx - hs / 2,
            y: hy - hs / 2,
            width: hs,
            height: hs,
            fill: "#fff",
            stroke: "#2563eb",
            "stroke-width": sw,
            "data-handle": i,
            "data-sid": id,
            cursor: HANDLE_CURSORS[(i + cursorShift) % 8],
          }),
        );
      }
    }
    if (sg !== g) g.appendChild(sg);
  }
  _appendRenderNode(g);
}

function renderPreview(shape) {
  removePreview();
  if (!shape || !_vp) return;
  const page = getCurrentPage();
  const el = renderShape(shape, page.scale, []);
  if (!el) return;
  el.id = "preview-shape";
  el.style.pointerEvents = "none";
  // 鉛筆は描画中も実際の色・太さで見せる（青の上書きをしない）
  if (shape.type !== "pencil") {
    el.setAttribute("opacity", "0.4");
    el.setAttribute("stroke", "#2563eb");
    if (shape.type !== "line" && shape.type !== "dimension")
      el.setAttribute("fill", "rgba(37,99,235,0.06)");
  }
  _appendToRenderRoot("preview-root", el);
}
function removePreview() {
  _clearRenderRoot("preview-root");
}

// ── スナップインジケーター ─────────────────────────────────────
// snapType ごとに異なる形状を描画する
//   endpoint     → □ (小さな正方形)
//   midpoint     → △ (小さな三角形)
//   center       → ◎ (二重円)
//   intersection → × (クロス)
//   perpendicular→ ⊥ (垂線記号)
//   null/other   → ○ (フォールバック円)
//
function renderSnapIndicator(px, py, zoom, snapType) {
  removeSnapIndicator();
  if (!_vp) return;
  const s = 2.5 / zoom; // サイズ基準
  const sw = 0.5 / zoom; // stroke-width
  const col = "#2563eb";
  const base = {
    id: "snap-ind",
    fill: "none",
    stroke: col,
    "stroke-width": sw,
    "pointer-events": "none",
  };
  let el;

  switch (snapType) {
    case "endpoint": {
      // 小さな正方形
      el = se("rect", {
        ...base,
        x: px - s,
        y: py - s,
        width: s * 2,
        height: s * 2,
      });
      break;
    }
    case "midpoint": {
      // 小さな三角形
      const pts = `${px},${py - s} ${px + s},${py + s} ${px - s},${py + s}`;
      el = se("polygon", { ...base, points: pts });
      break;
    }
    case "center": {
      // 二重円（外円 + 内円）
      const g = se("g", { id: "snap-ind", "pointer-events": "none" });
      g.appendChild(
        se("circle", {
          fill: "none",
          stroke: col,
          "stroke-width": sw,
          cx: px,
          cy: py,
          r: s,
        }),
      );
      g.appendChild(
        se("circle", {
          fill: col,
          stroke: "none",
          cx: px,
          cy: py,
          r: sw * 1.5,
        }),
      );
      _appendToRenderRoot("snap-root", g);
      return;
    }
    case "intersection": {
      // × マーク
      const g = se("g", { id: "snap-ind", "pointer-events": "none" });
      g.appendChild(
        se("line", {
          stroke: col,
          "stroke-width": sw,
          x1: px - s,
          y1: py - s,
          x2: px + s,
          y2: py + s,
        }),
      );
      g.appendChild(
        se("line", {
          stroke: col,
          "stroke-width": sw,
          x1: px + s,
          y1: py - s,
          x2: px - s,
          y2: py + s,
        }),
      );
      _appendToRenderRoot("snap-root", g);
      return;
    }
    case "guide": {
      // ◇（ガイド色のひし形）
      const pts = `${px},${py - s} ${px + s},${py} ${px},${py + s} ${px - s},${py}`;
      el = se("polygon", { ...base, stroke: "#0ea5e9", points: pts });
      break;
    }
    case "perpendicular": {
      // ⊥ 記号（水平線 + 垂直線）
      const g = se("g", { id: "snap-ind", "pointer-events": "none" });
      g.appendChild(
        se("line", {
          stroke: col,
          "stroke-width": sw,
          x1: px - s,
          y1: py + s * 0.6,
          x2: px + s,
          y2: py + s * 0.6,
        }),
      );
      g.appendChild(
        se("line", {
          stroke: col,
          "stroke-width": sw,
          x1: px,
          y1: py - s,
          x2: px,
          y2: py + s * 0.6,
        }),
      );
      _appendToRenderRoot("snap-root", g);
      return;
    }
    default: {
      // フォールバック: 円
      el = se("circle", { ...base, cx: px, cy: py, r: s });
      break;
    }
  }
  _appendToRenderRoot("snap-root", el);
}
function removeSnapIndicator() {
  _clearRenderRoot("snap-root");
}
