"use strict";

// ── Bezier draw state ─────────────────────────────────────────
// nodes: [{x, y, h1:{x,y}|null, h2:{x,y}|null}]
// h1 = incoming handle, h2 = outgoing handle
let _bezierDraw = null;
// { nodes, isDragging, cursorRP }

let _bezierEditId = null; // shape ID in edit mode
let _bezierDragH = null; // { nodeIdx, type:'anchor'|'h1'|'h2', origNodes }
let _bezierSelNodes = new Set(); // edit mode: selected anchor indices

// ── SVG path string ───────────────────────────────────────────
function bezierPathToD(nodes, closed, scale) {
  if (!nodes || !nodes.length) return "";
  const px = (v) => realToPaper(v, scale);
  const pt = (n) => `${px(n.x)},${px(n.y)}`;

  let d = "";
  let subStart = -1; // index of current subpath's first node
  let prev = null; // last non-break node

  for (let i = 0; i < nodes.length; i++) {
    const cur = nodes[i];

    if (cur.break || i === 0) {
      // close previous subpath if needed
      if (closed && subStart >= 0 && prev) {
        const s = nodes[subStart];
        if (prev.h2 || s.h1) {
          const cp1 = prev.h2 ?? prev,
            cp2 = s.h1 ?? s;
          d += ` C ${px(cp1.x)},${px(cp1.y)} ${px(cp2.x)},${px(cp2.y)} ${pt(s)}`;
        }
        d += " Z";
      }
      // start new subpath
      d += `${d ? " " : ""}M ${pt(cur)}`;
      subStart = i;
      prev = cur;
      continue;
    }

    if (prev.h2 || cur.h1) {
      const cp1 = prev.h2 ?? prev,
        cp2 = cur.h1 ?? cur;
      d += ` C ${px(cp1.x)},${px(cp1.y)} ${px(cp2.x)},${px(cp2.y)} ${pt(cur)}`;
    } else {
      d += ` L ${pt(cur)}`;
    }
    prev = cur;
  }

  // close last subpath
  if (closed && subStart >= 0 && prev) {
    const s = nodes[subStart];
    if (prev !== s && (prev.h2 || s.h1)) {
      const cp1 = prev.h2 ?? prev,
        cp2 = s.h1 ?? s;
      d += ` C ${px(cp1.x)},${px(cp1.y)} ${px(cp2.x)},${px(cp2.y)} ${pt(s)}`;
    }
    d += " Z";
  }
  return d;
}

// BBox for bezier shape (simple anchor-point bbox, conservative)
function bezierBBox(shape, scale) {
  if (!shape.nodes?.length) return null;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const n of shape.nodes) {
    if (n.break) continue;
    const px = realToPaper(n.x, scale),
      py = realToPaper(n.y, scale);
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
    for (const h of [n.h1, n.h2]) {
      if (!h) continue;
      const hx = realToPaper(h.x, scale),
        hy = realToPaper(h.y, scale);
      if (hx < minX) minX = hx;
      if (hy < minY) minY = hy;
      if (hx > maxX) maxX = hx;
      if (hy > maxY) maxY = hy;
    }
  }
  return isFinite(minX)
    ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
    : null;
}

// ── Draw tool ─────────────────────────────────────────────────
function startBezierDraw() {
  _bezierDraw = null;
}

// Snap `pt` so the vector from `from` is constrained to 0/45/90… increments.
function _bezierAngleSnap(from, pt) {
  const dx = pt.x - from.x,
    dy = pt.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return { x: pt.x, y: pt.y };
  // 15° increments (0/15/30/45…) — fine enough to hit 45° corners precisely.
  const step = Math.PI / 12;
  const snapped = Math.round(Math.atan2(dy, dx) / step) * step;
  return {
    x: from.x + len * Math.cos(snapped),
    y: from.y + len * Math.sin(snapped),
  };
}

// 1mmモード: 確定座標（ノード・ハンドルの絶対位置）を実寸 1mm に丸める。
// カーソル(rp)だけ丸めても「元位置＋移動量」では元の端数が残るため、結果側で丸める。
function _bezierQ(p) {
  return typeof quantizeRealPointForUnitMode === "function"
    ? quantizeRealPointForUnitMode(p)
    : p;
}

// Smart guides: snap the cursor so it lines up (same x or same y) with an
// already-placed node. Returns the snapped real point + guide segments (paper
// coords) to draw. This is what makes a precise square easy: each new corner
// locks onto the previous corners' axes.
function _bezierAlignSnap(rp, pp) {
  const out = { x: rp.x, y: rp.y, guides: [] };
  if (!_bezierDraw || !pp || !_bezierDraw.nodes.length) return out;
  const scale = getCurrentPage().scale;
  const zoom = getState().zoom;
  const TH = 6 / zoom; // tolerance in paper px
  let bestV = null,
    bestVd = TH; // match X (vertical guide)
  let bestH = null,
    bestHd = TH; // match Y (horizontal guide)
  for (const n of _bezierDraw.nodes) {
    if (n.break) continue;
    const npx = realToPaper(n.x, scale),
      npy = realToPaper(n.y, scale);
    const dxp = Math.abs(pp.x - npx);
    if (dxp < bestVd) ((bestVd = dxp), (bestV = { x: n.x, px: npx, py: npy }));
    const dyp = Math.abs(pp.y - npy);
    if (dyp < bestHd) ((bestHd = dyp), (bestH = { y: n.y, px: npx, py: npy }));
  }
  if (bestV) {
    out.x = bestV.x;
    out.guides.push({ x1: bestV.px, y1: bestV.py, x2: bestV.px, y2: pp.y });
  }
  if (bestH) {
    out.y = bestH.y;
    out.guides.push({ x1: bestH.px, y1: bestH.py, x2: pp.x, y2: bestH.py });
  }
  return out;
}

// ペンツールで既存の開いたパスの端点をクリック → そのパスの続きを描く（Illustrator 互換）。
// 先頭側の端点なら nodes を反転し、常に末尾から伸ばす。
function _findOpenBezierEndpoint(pp) {
  if (!pp) return null;
  const page = getCurrentPage();
  const zoom = getState().zoom;
  const tol = 10 / zoom;
  let best = null;
  for (const layer of page.layers) {
    if (layer.visible === false || layer.locked) continue;
    for (const s of layer.shapes) {
      if (s.type !== "bezier" || s.closed || s.locked || s.ghost) continue;
      const nodes = s.nodes || [];
      if (nodes.length < 2 || nodes.some((n, i) => i > 0 && n.break)) continue;
      for (const [which, n] of [["start", nodes[0]], ["end", nodes[nodes.length - 1]]]) {
        const d = Math.hypot(pp.x - realToPaper(n.x, page.scale), pp.y - realToPaper(n.y, page.scale));
        if (d < tol && (!best || d < best.d)) best = { shape: s, which, d };
      }
    }
  }
  return best;
}

function _reverseBezierNodes(nodes) {
  return nodes
    .slice()
    .reverse()
    .map((n) => ({ ...n, h1: n.h2 ? { ...n.h2 } : null, h2: n.h1 ? { ...n.h1 } : null, break: undefined }));
}

function handleBezierDown(rp, pp, shiftKey, altKey) {
  if (!_bezierDraw) {
    const hit = _findOpenBezierEndpoint(pp);
    if (hit) {
      let nodes = JSON.parse(JSON.stringify(hit.shape.nodes));
      if (hit.which === "start") nodes = _reverseBezierNodes(nodes);
      for (const n of nodes) delete n.break;
      _bezierDraw = {
        nodes,
        continueId: hit.shape.id,
        baseCount: nodes.length,
        isDragging: false,
        dragAlt: false,
        cursorRP: { ...rp },
        cursorPP: pp ? { ...pp } : null,
      };
      getState().selectedShapeIds = [hit.shape.id];
      render();
      renderBezierOverlay();
      return;
    }
    _bezierDraw = {
      nodes: [{ x: rp.x, y: rp.y, h1: null, h2: null }],
      isDragging: true,
      dragAlt: !!altKey,
      cursorRP: { ...rp },
      cursorPP: pp ? { ...pp } : null,
    };
    render();
    renderBezierOverlay();
    return;
  }
  // Click near first node → close path (threshold: ~10 paper px at current zoom)
  if (_bezierDraw.nodes.length > 1 && pp) {
    const page = getCurrentPage();
    const first = _bezierDraw.nodes[0];
    const fpx = realToPaper(first.x, page.scale),
      fpy = realToPaper(first.y, page.scale);
    const zoom = getState().zoom;
    if (Math.hypot(pp.x - fpx, pp.y - fpy) < 10 / zoom) {
      commitBezierPath(true);
      return;
    }
  }
  // Shift → constrain the new segment to a 15° increment from the previous
  // anchor. Otherwise apply smart alignment to previous corners' axes.
  let np = { x: rp.x, y: rp.y };
  if (shiftKey) {
    const prev = _bezierDraw.nodes[_bezierDraw.nodes.length - 1];
    np = _bezierAngleSnap(prev, rp);
  } else {
    const al = _bezierAlignSnap(rp, pp);
    np = { x: al.x, y: al.y };
  }
  np = _bezierQ(np);
  _bezierDraw.nodes.push({ x: np.x, y: np.y, h1: null, h2: null });
  _bezierDraw.isDragging = true;
  // Alt → break the handle: this corner's outgoing tangent is set independently
  // of its incoming side (keeps a sharp "tip" on one side, curve on the other).
  _bezierDraw.dragAlt = !!altKey;
  render();
  renderBezierOverlay();
}

function handleBezierMove(rp, pp, shiftKey, altKey) {
  if (!_bezierDraw) return;
  _bezierDraw.cursorRP = { ...rp };
  _bezierDraw.cursorPP = pp ? { ...pp } : null;
  _bezierDraw.shiftKey = !!shiftKey;
  _bezierDraw.alignGuides = null;
  if (_bezierDraw.isDragging) {
    const last = _bezierDraw.nodes[_bezierDraw.nodes.length - 1];
    // Alt can be (re)pressed mid-drag to toggle the break.
    const broken = _bezierDraw.dragAlt || !!altKey;
    _bezierDraw.dragAlt = broken;
    let hp = { x: rp.x, y: rp.y };
    if (shiftKey) hp = _bezierAngleSnap(last, rp); // snap handle direction to 15°
    hp = _bezierQ(hp);
    const dx = hp.x - last.x,
      dy = hp.y - last.y;
    if (Math.hypot(dx, dy) > 1) {
      last.h2 = { x: last.x + dx, y: last.y + dy };
      // Mirror to h1 for a smooth node; with Alt, leave the incoming side a corner.
      last.h1 = broken ? null : { x: last.x - dx, y: last.y - dy };
    } else {
      last.h2 = null;
      last.h1 = null;
    }
  } else if (_bezierDraw.nodes.length) {
    // Hover preview snaps too, so the ghost segment matches where the click lands.
    if (shiftKey) {
      const prev = _bezierDraw.nodes[_bezierDraw.nodes.length - 1];
      _bezierDraw.cursorRP = _bezierQ(_bezierAngleSnap(prev, rp));
    } else {
      const al = _bezierAlignSnap(rp, pp);
      _bezierDraw.cursorRP = _bezierQ({ x: al.x, y: al.y });
      _bezierDraw.alignGuides = al.guides.length ? al.guides : null;
    }
  }
  render();
  renderBezierOverlay();
}

function handleBezierUp() {
  if (_bezierDraw) _bezierDraw.isDragging = false;
}

function handleBezierDblClick(rp) {
  if (!_bezierDraw || _bezierDraw.nodes.length < 1) return;
  // Remove the last node added on mousedown of this dblclick
  if (_bezierDraw.nodes.length > 1) _bezierDraw.nodes.pop();
  commitBezierPath(false);
}

function handleBezierKey(e) {
  if (!_bezierDraw) return false;
  if (e.key === "Escape") {
    cancelBezierDraw();
    return true;
  }
  if (e.key === "Enter") {
    // 続き描きのときは元の開閉状態（開）を保つ。新規は 3 点以上で閉じる従来挙動。
    commitBezierPath(!_bezierDraw.continueId && _bezierDraw.nodes.length > 2);
    return true;
  }
  if (e.key === "Backspace" || e.key === "Delete") {
    // 最後に置いたアンカーを取り消す（続き描きの場合は元のノードまでは消さない）
    const min = _bezierDraw.baseCount || 0;
    if (_bezierDraw.nodes.length > Math.max(min, 1)) {
      _bezierDraw.nodes.pop();
      _bezierDraw.isDragging = false;
      render();
      renderBezierOverlay();
    } else if (!min) {
      cancelBezierDraw();
    }
    return true;
  }
  return false;
}

function cancelBezierDraw() {
  _bezierDraw = null;
  render();
}

function commitBezierPath(closed) {
  const nodes = _bezierDraw?.nodes;
  if (!nodes || nodes.length < 2) {
    cancelBezierDraw();
    return;
  }
  if (_bezierDraw.continueId) {
    const res = findShapeById(_bezierDraw.continueId);
    const id = _bezierDraw.continueId;
    if (res && res.shape.type === "bezier" && (nodes.length > (_bezierDraw.baseCount || 0) || closed)) {
      res.shape.nodes = JSON.parse(JSON.stringify(nodes));
      res.shape.closed = !!closed;
      if (typeof markShapeDirty === "function") markShapeDirty(id);
      pushHistory();
    }
    _bezierDraw = null;
    getState().selectedShapeIds = [id];
    updateToolbar();
    render();
    uiUpdate();
    return;
  }
  const id = genId("bezier");
  const style = getState();
  addShape({
    id,
    type: "bezier",
    nodes: JSON.parse(JSON.stringify(nodes)),
    closed,
    stroke: style.drawStroke || "#1a1a2e",
    fill: style.drawFill ?? "none",
    strokeWidth:
      typeof style.drawStrokeWidth === "number" && style.drawStrokeWidth > 0
        ? style.drawStrokeWidth
        : "medium",
  });
  _bezierDraw = null;
  const state = getState();
  state.selectedShapeIds = [id];
  updateToolbar();
  render();
  uiUpdate();
}

// _doRender の末尾と各イベントハンドラから呼ばれる。冪等（既存オーバーレイを差し替え）
function renderBezierOverlay() {
  if (!_vp) return;
  _vp.querySelector("#bezier-overlay")?.remove();
  if (!_bezierDraw) return;
  const page = getCurrentPage();
  const { nodes, cursorRP, cursorPP, isDragging } = _bezierDraw;
  if (!cursorRP || !nodes.length) return;

  const scale = page.scale;
  const zoom = getState().zoom;
  const hs = (4.5 * touchUiScale()) / zoom;
  const vsw = 0.5 / zoom;
  const blue = "#2563eb";
  const sw = LINE_WIDTHS.medium / zoom;

  const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
  g.id = "bezier-overlay";
  g.style.pointerEvents = "none";

  const rp2p = (v) => realToPaper(v, scale);
  const rpx = (n) => rp2p(n.x),
    rpy = (n) => rp2p(n.y);

  // Smart alignment guides (Figma-red) — drawn first so they sit behind the path.
  if (_bezierDraw.alignGuides) {
    for (const gl of _bezierDraw.alignGuides) {
      g.appendChild(
        se("line", {
          x1: gl.x1,
          y1: gl.y1,
          x2: gl.x2,
          y2: gl.y2,
          stroke: "#f24822",
          "stroke-width": vsw,
          "stroke-dasharray": `${3 / zoom} ${2 / zoom}`,
        }),
      );
    }
  }

  const last = nodes[nodes.length - 1];

  if (isDragging) {
    // ── Drag mode: user is pulling handles on the most recently placed node ──

    // 1. Placed path so far (nodes before the current one)
    if (nodes.length >= 2) {
      const d = bezierPathToD(nodes.slice(0, -1), false, scale);
      if (d)
        g.appendChild(
          se("path", {
            d,
            stroke: blue,
            "stroke-width": sw,
            fill: "none",
            opacity: "0.8",
          }),
        );
    }

    // 2. Anchor squares for all confirmed nodes
    for (const n of nodes) {
      const px = rpx(n),
        py = rpy(n);
      g.appendChild(
        se("rect", {
          x: px - hs / 2,
          y: py - hs / 2,
          width: hs,
          height: hs,
          fill: "#fff",
          stroke: blue,
          "stroke-width": vsw,
        }),
      );
    }

    // 3. Handle arms on the node being dragged
    const px = rpx(last),
      py = rpy(last);
    if (last.h2) {
      const hx = rp2p(last.h2.x),
        hy = rp2p(last.h2.y);
      g.appendChild(
        se("line", {
          x1: px,
          y1: py,
          x2: hx,
          y2: hy,
          stroke: blue,
          "stroke-width": sw,
        }),
      );
      g.appendChild(se("circle", { cx: hx, cy: hy, r: 4 / zoom, fill: blue }));
    }
    if (last.h1) {
      const hx = rp2p(last.h1.x),
        hy = rp2p(last.h1.y);
      g.appendChild(
        se("line", {
          x1: px,
          y1: py,
          x2: hx,
          y2: hy,
          stroke: blue,
          "stroke-width": sw,
          opacity: "0.5",
        }),
      );
      g.appendChild(
        se("circle", {
          cx: hx,
          cy: hy,
          r: 3 / zoom,
          fill: blue,
          opacity: "0.6",
        }),
      );
    }
  } else {
    // ── Hover mode: show committed path + ghost segment from last node to cursor ──

    // 1. Full placed path
    if (nodes.length >= 2) {
      const d = bezierPathToD(nodes, false, scale);
      if (d)
        g.appendChild(
          se("path", {
            d,
            stroke: blue,
            "stroke-width": sw,
            fill: "none",
            opacity: "0.8",
          }),
        );
    }

    // 2. Ghost segment: last → cursor, respecting last.h2 for curve
    const lx = rpx(last),
      ly = rpy(last);
    const cx = rp2p(cursorRP.x),
      cy = rp2p(cursorRP.y);
    let ghostD;
    if (last.h2) {
      // Smooth node: use h2 as cp1, cursor as cp2+endpoint (straight into cursor)
      const cp1x = rp2p(last.h2.x),
        cp1y = rp2p(last.h2.y);
      ghostD = `M ${lx},${ly} C ${cp1x},${cp1y} ${cx},${cy} ${cx},${cy}`;
    } else {
      ghostD = `M ${lx},${ly} L ${cx},${cy}`;
    }
    g.appendChild(
      se("path", {
        d: ghostD,
        stroke: blue,
        "stroke-width": sw,
        fill: "none",
        "stroke-dasharray": `${4 / zoom} ${3 / zoom}`,
        opacity: "0.6",
      }),
    );

    // 3. Anchor squares + handle arms for all placed nodes
    for (const n of nodes) {
      const px = rpx(n),
        py = rpy(n);
      for (const h of [n.h1, n.h2]) {
        if (!h) continue;
        const hx = rp2p(h.x),
          hy = rp2p(h.y);
        g.appendChild(
          se("line", {
            x1: px,
            y1: py,
            x2: hx,
            y2: hy,
            stroke: blue,
            "stroke-width": 0.4 / zoom,
            opacity: "0.6",
          }),
        );
        g.appendChild(
          se("circle", {
            cx: hx,
            cy: hy,
            r: 3 / zoom,
            fill: blue,
            opacity: "0.7",
          }),
        );
      }
      g.appendChild(
        se("rect", {
          x: px - hs / 2,
          y: py - hs / 2,
          width: hs,
          height: hs,
          fill: "#fff",
          stroke: blue,
          "stroke-width": vsw,
        }),
      );
    }

    // 4. Close-path ring: when cursor is within ~10px (paper) of first node
    if (nodes.length > 1 && cursorPP) {
      const first = nodes[0];
      const fpx = realToPaper(first.x, scale),
        fpy = realToPaper(first.y, scale);
      const distPaper = Math.hypot(cursorPP.x - fpx, cursorPP.y - fpy);
      if (distPaper < 10 / zoom) {
        g.appendChild(
          se("circle", {
            cx: fpx,
            cy: fpy,
            r: 7 / zoom,
            fill: "none",
            stroke: blue,
            "stroke-width": vsw * 2,
            opacity: "0.9",
          }),
        );
      }
    }
  }

  // ── HUD: length (mm) + angle, so connecting/snapping is legible ──
  {
    const last = nodes[nodes.length - 1];
    let vx, vy, anchor;
    if (isDragging && last.h2) {
      vx = last.h2.x - last.x;
      vy = last.h2.y - last.y;
      anchor = last;
    } else if (!isDragging) {
      vx = cursorRP.x - last.x;
      vy = cursorRP.y - last.y;
      anchor = last;
    }
    if (anchor && Math.hypot(vx, vy) > 0.5) {
      const lenMm = Math.hypot(vx, vy) / 10;
      let deg = (-Math.atan2(vy, vx) * 180) / Math.PI; // screen y is down → negate
      if (deg < 0) deg += 360;
      const label = `${fmtNum(lenMm)} mm  ${deg.toFixed(0)}°`;
      const fs = 11 / zoom;
      const lx = realToPaper(cursorRP.x, scale) + 12 / zoom;
      const ly = realToPaper(cursorRP.y, scale) - 12 / zoom;
      const padX = 4 / zoom,
        padY = 3 / zoom;
      const w = label.length * fs * 0.55 + padX * 2;
      g.appendChild(
        se("rect", {
          x: lx - padX,
          y: ly - fs,
          width: w,
          height: fs + padY * 2,
          rx: 3 / zoom,
          fill: "#1a1a2e",
          opacity: "0.85",
        }),
      );
      const t = se("text", {
        x: lx,
        y: ly + padY,
        "font-size": fs,
        "font-family": "Helvetica,Arial,sans-serif",
        fill: "#fff",
      });
      t.textContent = label;
      g.appendChild(t);
    }
  }

  _vp.appendChild(g);
}

// ── Edit mode handles ─────────────────────────────────────────
function renderBezierEditHandles(shape, page, zoom, g) {
  const scale = page.scale;
  const hs = (5 * touchUiScale()) / zoom,
    vsw = 0.5 / zoom,
    hr = (3.5 * touchUiScale()) / zoom;

  for (let ni = 0; ni < shape.nodes.length; ni++) {
    const n = shape.nodes[ni];
    const px = realToPaper(n.x, scale),
      py = realToPaper(n.y, scale);

    // Handle arms + circles
    for (const type of ["h1", "h2"]) {
      const h = n[type];
      if (!h) continue;
      const hx = realToPaper(h.x, scale),
        hy = realToPaper(h.y, scale);
      g.appendChild(
        se("line", {
          x1: px,
          y1: py,
          x2: hx,
          y2: hy,
          stroke: "#2563eb",
          "stroke-width": 0.4 / zoom,
          "pointer-events": "none",
          opacity: "0.6",
        }),
      );
      g.appendChild(
        se("circle", {
          cx: hx,
          cy: hy,
          r: hr,
          fill: "#2563eb",
          stroke: "#fff",
          "stroke-width": vsw,
          "data-bezier-handle": `${ni},${type}`,
          "data-sid": shape.id,
          cursor: "crosshair",
        }),
      );
    }

    // Anchor square（選択中は塗りつぶし）
    const selected = _bezierSelNodes.has(ni);
    g.appendChild(
      se("rect", {
        x: px - hs / 2,
        y: py - hs / 2,
        width: hs,
        height: hs,
        fill: selected ? "#2563eb" : "#fff",
        stroke: "#2563eb",
        "stroke-width": vsw,
        "data-bezier-anchor": ni,
        "data-sid": shape.id,
        cursor: "move",
      }),
    );
  }
}

// ── Edit mode interaction ─────────────────────────────────────
function handleBezierEditDown(e, rp) {
  // Anchor
  const anchorEl = e.target.closest("[data-bezier-anchor]");
  if (anchorEl) {
    const ni = parseInt(anchorEl.getAttribute("data-bezier-anchor"));
    const sid = anchorEl.getAttribute("data-sid");
    let shape = null;
    for (const layer of getCurrentPage().layers) {
      shape = layer.shapes.find((s) => s.id === sid);
      if (shape) break;
    }
    if (!shape) return false;
    // Alt-click an anchor → convert point type (Figma's convert-point tool):
    //   smooth (has handles) → corner (sharp, no handles),
    //   corner (no handles)  → smooth (handles aligned with neighbors).
    if (e.altKey) {
      _convertBezierNode(shape, ni);
      pushHistory();
      render();
      return true;
    }
    // アンカー選択（Shift で追加／解除）。選択中アンカーは Delete で削除・矢印キーで移動
    if (e.shiftKey) {
      if (_bezierSelNodes.has(ni)) _bezierSelNodes.delete(ni);
      else _bezierSelNodes.add(ni);
    } else if (!_bezierSelNodes.has(ni)) {
      _bezierSelNodes = new Set([ni]);
    }
    _bezierDragH = {
      nodeIdx: ni,
      type: "anchor",
      shapeId: sid,
      startRP: { ...rp },
      origNodes: JSON.parse(JSON.stringify(shape.nodes)),
    };
    return true;
  }
  // Handle circle
  const handleEl = e.target.closest("[data-bezier-handle]");
  if (handleEl) {
    const [ni, type] = handleEl.getAttribute("data-bezier-handle").split(",");
    const sid = handleEl.getAttribute("data-sid");
    let shape = null;
    for (const layer of getCurrentPage().layers) {
      shape = layer.shapes.find((s) => s.id === sid);
      if (shape) break;
    }
    if (!shape) return false;
    _bezierDragH = {
      nodeIdx: parseInt(ni),
      type,
      shapeId: sid,
      startRP: { ...rp },
      origNodes: JSON.parse(JSON.stringify(shape.nodes)),
    };
    return true;
  }
  // セグメント上をクリック → カーブ形状を保ったままアンカーを追加し、そのままドラッグ可能
  const editRes = _bezierEditId ? findShapeById(_bezierEditId) : null;
  const editShape = editRes?.shape;
  if (editShape?.type === "bezier" && !editRes.layer?.locked) {
    const hit = _hitBezierSegment(editShape, rp);
    if (hit) {
      const ni = _insertBezierNode(editShape, hit);
      _bezierSelNodes = new Set([ni]);
      if (typeof markShapeDirty === "function") markShapeDirty(editShape.id);
      _bezierDragH = {
        nodeIdx: ni,
        type: "anchor",
        shapeId: editShape.id,
        startRP: { ...rp },
        origNodes: JSON.parse(JSON.stringify(editShape.nodes)),
      };
      render();
      return true;
    }
  }
  return false;
}

// ── Segment geometry (edit mode) ──────────────────────────────
// 各セグメント {a, b, insertAt}。closed のときは各サブパスの閉じ辺も含む。
function _bezierSegments(shape) {
  const nodes = shape.nodes || [];
  const segs = [];
  let start = 0;
  for (let i = 0; i <= nodes.length; i++) {
    if (i === nodes.length || (i > 0 && nodes[i].break)) {
      const end = i - 1;
      for (let k = start; k < end; k++) segs.push({ a: k, b: k + 1, insertAt: k + 1 });
      if (shape.closed && end > start) segs.push({ a: end, b: start, insertAt: end + 1 });
      start = i;
    }
  }
  return segs;
}

function _bezierSegPoint(P0, P1, P2, P3, t) {
  const u = 1 - t;
  return {
    x: u * u * u * P0.x + 3 * u * u * t * P1.x + 3 * u * t * t * P2.x + t * t * t * P3.x,
    y: u * u * u * P0.y + 3 * u * u * t * P1.y + 3 * u * t * t * P2.y + t * t * t * P3.y,
  };
}

function _hitBezierSegment(shape, rp) {
  const page = getCurrentPage();
  const tol = paperToRealDist(6 / (getState().zoom || 1), page.scale);
  let best = null;
  for (const seg of _bezierSegments(shape)) {
    const a = shape.nodes[seg.a], b = shape.nodes[seg.b];
    const P1 = a.h2 ?? a, P2 = b.h1 ?? b;
    const N = 48;
    for (let i = 1; i < N; i++) {
      const t = i / N;
      const q = _bezierSegPoint(a, P1, P2, b, t);
      const d = Math.hypot(q.x - rp.x, q.y - rp.y);
      if (d < tol && (!best || d < best.d)) best = { seg, t, d };
    }
  }
  return best;
}

// de Casteljau でセグメントを t で分割し、新アンカーを挿入。挿入位置の index を返す。
function _insertBezierNode(shape, hit) {
  const { seg, t } = hit;
  const nodes = shape.nodes;
  const a = nodes[seg.a], b = nodes[seg.b];
  const lerp = (p, q) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
  let node;
  if (!a.h2 && !b.h1) {
    node = { ...lerp(a, b), h1: null, h2: null };
  } else {
    const P1 = a.h2 ?? { x: a.x, y: a.y }, P2 = b.h1 ?? { x: b.x, y: b.y };
    const Q0 = lerp(a, P1), Q1 = lerp(P1, P2), Q2 = lerp(P2, b);
    const R0 = lerp(Q0, Q1), R1 = lerp(Q1, Q2);
    const S = lerp(R0, R1);
    if (a.h2) a.h2 = Q0;
    if (b.h1) b.h1 = Q2;
    node = { x: S.x, y: S.y, h1: R0, h2: R1 };
  }
  nodes.splice(seg.insertAt, 0, node);
  return seg.insertAt;
}

// 選択中アンカーを削除。2 点未満になったら図形ごと削除する。
function deleteSelectedBezierNodes() {
  if (!_bezierEditId || !_bezierSelNodes.size) return false;
  const res = findShapeById(_bezierEditId);
  const shape = res?.shape;
  if (!shape || shape.type !== "bezier" || res.layer?.locked) return false;
  const idx = [..._bezierSelNodes].sort((x, y) => y - x);
  for (const i of idx) {
    const n = shape.nodes[i];
    if (!n) continue;
    const next = shape.nodes[i + 1];
    if (n.break && next && !next.break) next.break = true;
    shape.nodes.splice(i, 1);
  }
  if (shape.nodes[0]) delete shape.nodes[0].break;
  _bezierSelNodes = new Set();
  if (shape.nodes.length < 2) {
    const id = shape.id;
    exitBezierEditMode();
    getState().selectedShapeIds = [id];
    deleteSelectedShapes();
    return true;
  }
  if (shape.nodes.length < 3) shape.closed = false;
  if (typeof markShapeDirty === "function") markShapeDirty(shape.id);
  pushHistory();
  return true;
}

// 選択中アンカーを（ハンドルごと）dx, dy だけ動かす
function nudgeSelectedBezierNodes(dx, dy) {
  if (!_bezierEditId || !_bezierSelNodes.size) return false;
  const res = findShapeById(_bezierEditId);
  const shape = res?.shape;
  if (!shape || shape.type !== "bezier" || res.layer?.locked) return false;
  // 1mmモード: 先頭の選択アンカーが 1mm 格子に乗るよう移動量を補正（端数のあるノードも整数mmへ揃う）
  const lead = shape.nodes[Math.min(..._bezierSelNodes)];
  if (lead) {
    const q = _bezierQ({ x: lead.x + dx, y: lead.y + dy });
    dx = q.x - lead.x;
    dy = q.y - lead.y;
  }
  for (const i of _bezierSelNodes) {
    const n = shape.nodes[i];
    if (!n) continue;
    n.x += dx;
    n.y += dy;
    if (n.h1) n.h1 = { x: n.h1.x + dx, y: n.h1.y + dy };
    if (n.h2) n.h2 = { x: n.h2.x + dx, y: n.h2.y + dy };
  }
  if (typeof markShapeDirty === "function") markShapeDirty(shape.id);
  pushHistory();
  return true;
}

function toggleBezierClosed(shapeId) {
  const res = findShapeById(shapeId);
  const shape = res?.shape;
  if (!shape || shape.type !== "bezier" || res.layer?.locked) return false;
  if (!shape.closed && shape.nodes.length < 3) return false;
  shape.closed = !shape.closed;
  if (typeof markShapeDirty === "function") markShapeDirty(shape.id);
  pushHistory();
  return true;
}

function handleBezierEditMove(rp, shiftKey, altKey) {
  if (!_bezierDragH) return false;
  const { nodeIdx, type, shapeId, startRP, origNodes } = _bezierDragH;
  // クリックだけ（数 px 未満の手ぶれ）ではノードを動かさない
  if (!_bezierDragH.started) {
    const page = getCurrentPage();
    const thresh = paperToRealDist(3 / (getState().zoom || 1), page.scale);
    if (Math.hypot(rp.x - startRP.x, rp.y - startRP.y) < thresh) return true;
    _bezierDragH.started = true;
  }
  let shape = null;
  for (const layer of getCurrentPage().layers) {
    shape = layer.shapes.find((s) => s.id === shapeId);
    if (shape) break;
  }
  if (!shape) return false;
  const orig = origNodes[nodeIdx];
  let dx, dy;

  if (type === "anchor") {
    // 掴んだアンカーはスナップ済みカーソル位置そのものへ置く（グリッド・他図形に吸着）。
    // 「元位置＋移動量」だと元の端数・グリッドからのズレが残るため。
    let target = { x: rp.x, y: rp.y };
    if (shiftKey) target = _bezierAngleSnap(orig, target);
    target = _bezierQ(target);
    dx = target.x - orig.x;
    dy = target.y - orig.y;
    // Move anchor(s) + both handles by same delta（複数選択中はまとめて移動）
    const targets = _bezierSelNodes.has(nodeIdx) ? [..._bezierSelNodes] : [nodeIdx];
    for (const i of targets) {
      const o = origNodes[i];
      if (!o) continue;
      shape.nodes[i] = {
        ...o,
        x: o.x + dx,
        y: o.y + dy,
        h1: o.h1 ? { x: o.h1.x + dx, y: o.h1.y + dy } : null,
        h2: o.h2 ? { x: o.h2.x + dx, y: o.h2.y + dy } : null,
      };
    }
  } else {
    // Shift → constrain handle direction to a 15° increment from its anchor.
    let target = { x: rp.x, y: rp.y };
    if (shiftKey) target = _bezierAngleSnap(orig, target);
    // Move just this handle（スナップ済みカーソル位置へ）
    const h = _bezierQ(target);
    shape.nodes[nodeIdx] = { ...orig, [type]: h };
    // Mirror opposite handle for smooth nodes; Alt breaks the mirror (independent corner).
    // 一度 Alt で折ったらそのドラッグ中は折れたまま。既に折れている（一直線でない）
    // ハンドルは Alt なしでも片側だけ動かす（次のドラッグで勝手に一直線へ戻さない）。
    const opp = type === "h1" ? "h2" : "h1";
    if (altKey) _bezierDragH.broken = true;
    if (_bezierDragH.broken == null) _bezierDragH.broken = !_bezierHandlesCollinear(orig);
    if (orig[opp] && !_bezierDragH.broken) {
      const len = Math.hypot(orig[opp].x - orig.x, orig[opp].y - orig.y);
      const newDx = h.x - orig.x,
        newDy = h.y - orig.y;
      const newLen = Math.hypot(newDx, newDy) || 1;
      shape.nodes[nodeIdx][opp] = {
        x: orig.x - (newDx / newLen) * len,
        y: orig.y - (newDy / newLen) * len,
      };
    }
  }
  // liveUpdateShapes bumps the render version (markShapeDirty) so the path itself
  // rebuilds — a plain render() would hit the shape-cache and only move the
  // handle, leaving the curve frozen until release.
  if (typeof liveUpdateShapes === "function") liveUpdateShapes([shapeId]);
  else render();
  return true;
}

// h1 と h2 がアンカーを挟んで一直線（スムーズ）か。片側が無ければ false（＝連動させない）
function _bezierHandlesCollinear(n) {
  if (!n?.h1 || !n?.h2) return false;
  const ax = n.h1.x - n.x, ay = n.h1.y - n.y;
  const bx = n.h2.x - n.x, by = n.h2.y - n.y;
  const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
  if (la < 1e-6 || lb < 1e-6) return true;
  // 反対向き（内積 ≈ -1）を許容誤差 ~2° で判定
  return (ax * bx + ay * by) / (la * lb) < -0.999;
}

function handleBezierEditUp() {
  if (!_bezierDragH) return false;
  pushHistory();
  _bezierDragH = null;
  return true;
}

// Toggle a node between corner (no handles) and smooth (mirrored handles).
function _convertBezierNode(shape, ni) {
  const nodes = shape.nodes;
  const n = nodes[ni];
  if (!n) return;
  if (n.h1 || n.h2) {
    // smooth → corner
    n.h1 = null;
    n.h2 = null;
    return;
  }
  // corner → smooth: align handles along the line joining the neighbours,
  // length ~1/3 of the gap to each side (Figma-style auto-smooth).
  const prev = nodes[ni - 1];
  const next = nodes[ni + 1];
  const a = prev && !prev.break ? prev : n;
  const b = next && !next.break ? next : n;
  let tx = b.x - a.x,
    ty = b.y - a.y;
  const tlen = Math.hypot(tx, ty);
  if (tlen < 1e-6) {
    tx = 1;
    ty = 0;
  } else {
    tx /= tlen;
    ty /= tlen;
  }
  const d1 = (Math.hypot(n.x - a.x, n.y - a.y) || 30) / 3;
  const d2 = (Math.hypot(b.x - n.x, b.y - n.y) || 30) / 3;
  n.h1 = { x: n.x - tx * d1, y: n.y - ty * d1 };
  n.h2 = { x: n.x + tx * d2, y: n.y + ty * d2 };
}

function exitBezierEditMode() {
  _bezierEditId = null;
  _bezierDragH = null;
  _bezierSelNodes = new Set();
}
