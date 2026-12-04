// ── タッチ / ペン入力（スマホ・タブレット） ─────────────────────────
// キャンバスの描画・選択・ペン編集はすべて mouse イベント前提で書かれている
// （interaction.js / design-mode.js / path-editor.js）。ここではタッチ/ペンの
// PointerEvent を合成 MouseEvent に変換して同じ経路へ流すだけにし、エンジン側は
// 一切変えない。マウスはネイティブの mouse イベントのまま（ここでは素通し）。
//
//   1本指          → 左ボタンのドラッグ（作図・移動・ハンドル操作）
//   タップ         → クリック（mousedown + mouseup。click はブラウザが出す）
//   ダブルタップ   → dblclick（ペンの終了・テキスト編集など）
//   2本指          → パン + ピンチズーム（描画は始めない）
//
// トラックパッドモード（setTrackpadMode(true)、Chrome リモートデスクトップ風）:
//   画面上の仮想カーソルを指の移動量で動かし、操作はカーソル位置で行う。
//   1本指でなぞる   → カーソル移動（ホバー扱い。スナップの目印も出る）
//   タップ          → カーソル位置でクリック（2回でダブルクリック）
//   長押しして動かす → カーソル位置からドラッグ（作図・移動）
//   2本指           → パン + ピンチズーム、動かさず2本指タップで右クリック
//   ペンはトラックパッドモードでも直接操作のまま
//
// 1本目の指はすぐには mousedown にせず、少し動くか少し待つまで保留する。
// その間に2本目が来たら「ジェスチャー」とみなし、作図を始めずにパン/ズームする。

(function () {
  const COMMIT_MOVE_PX = 8; // これだけ動いたら1本指操作として確定
  const COMMIT_DELAY_MS = 90; // これだけ待っても2本目が来なければ確定
  const DBL_TAP_MS = 350;
  const DBL_TAP_PX = 24;
  const SUPPRESS_NATIVE_DBL_MS = 700;

  const pointers = new Map(); // pointerId → { x, y }
  let mode = "idle"; // idle | pending | single | gesture
  let primaryId = null;
  let pending = null; // { x, y, target, mods, timer }
  let gesture = null; // { mid0, dist0, zoom0, panX0, panY0 }
  let lastTap = null; // { t, x, y }
  let lastTouchAt = 0;
  let rafPending = false;
  let zoomChanged = false;

  const svg = () => document.getElementById("main-svg");

  // スマホ下部バーの Shift / Option トグル（mobile-ui.js）。押している間ずっと効く
  const sticky = { shiftKey: false, altKey: false };
  window.setStickyModifier = (key, on) => {
    if (key in sticky) sticky[key] = !!on;
  };
  window.getStickyModifiers = () => ({ ...sticky });

  function mods(e) {
    return {
      shiftKey: !!e.shiftKey || sticky.shiftKey,
      altKey: !!e.altKey || sticky.altKey,
      ctrlKey: !!e.ctrlKey,
      metaKey: !!e.metaKey,
    };
  }

  function fire(type, x, y, target, m, buttons) {
    const el =
      target ||
      document.elementFromPoint(x, y) ||
      svg() ||
      document.body;
    const ev = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      buttons,
      detail: type === "dblclick" ? 2 : 1,
      ...(m || {}),
    });
    el.dispatchEvent(ev);
  }

  function setTouchUiFromPointer(e) {
    if (typeof setTouchUi !== "function") return;
    setTouchUi(e.pointerType !== "mouse");
  }

  function commitSingle(curX, curY) {
    if (!pending) return;
    clearTimeout(pending.timer);
    const p = pending;
    pending = null;
    mode = "single";
    fire("mousedown", p.x, p.y, p.target, p.mods, 1);
    if (curX !== p.x || curY !== p.y) fire("mousemove", curX, curY, null, p.mods, 1);
  }

  function startGesture() {
    const pts = [...pointers.values()];
    if (pts.length < 2) return;
    const [a, b] = pts;
    const st = getState();
    const r = svg()?.getBoundingClientRect() || { left: 0, top: 0 };
    const mid0 = { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top };
    gesture = {
      mid0,
      // 拡大縮小の中心。トラックパッドモードは Mac と同じくカーソル位置、通常は2本指の中点
      anchor0:
        tp.on && tp.cursor
          ? { x: tp.cursor.x - r.left, y: tp.cursor.y - r.top }
          : { ...mid0 },
      dist0: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      zoom0: st.zoom,
      panX0: st.panX,
      panY0: st.panY,
      zooming: false,
    };
    mode = "gesture";
  }

  function updateGesture() {
    if (!gesture) return;
    const pts = [...pointers.values()];
    if (pts.length < 2) return;
    const [a, b] = pts;
    const st = getState();
    const r = svg()?.getBoundingClientRect() || { left: 0, top: 0 };
    const mid = { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top };
    const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    // 2本指スクロール中の指の間隔の揺れで倍率がふらつかないよう、4% 変わるまでは
    // 拡大縮小しない（一度始まったら、そのジェスチャー中はそのまま追従）
    let ratio = dist / gesture.dist0;
    if (!gesture.zooming && Math.abs(ratio - 1) < 0.04) ratio = 1;
    else gesture.zooming = true;
    const nz = Math.max(0.2, Math.min(50, gesture.zoom0 * ratio));
    // 開始時に拡大縮小の中心の下にあった点を、中心 + 指の移動量（スクロール）の位置に保つ
    const g = gesture;
    const cx = (g.anchor0.x - g.panX0) / g.zoom0;
    const cy = (g.anchor0.y - g.panY0) / g.zoom0;
    if (Math.abs(nz - st.zoom) > 1e-6) zoomChanged = true;
    st.zoom = nz;
    st.panX = g.anchor0.x + (mid.x - g.mid0.x) - cx * nz;
    st.panY = g.anchor0.y + (mid.y - g.mid0.y) - cy * nz;
    scheduleViewportFrame();
  }

  function scheduleViewportFrame() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      const st = getState();
      const el = document.getElementById("status-zoom");
      if (el) el.textContent = `${(st.zoom * 100).toFixed(0)}%`;
      if (zoomChanged) {
        zoomChanged = false;
        render(); // ズームは線幅(1/zoom)等が変わるためフルレンダー
      } else if (typeof applyViewportTransform === "function") {
        applyViewportTransform();
      } else {
        render();
      }
    });
  }

  function endAll() {
    if (tp.active) clearTimeout(tp.active.holdTimer);
    tp.active = null;
    if (pending) clearTimeout(pending.timer);
    pending = null;
    gesture = null;
    primaryId = null;
    mode = "idle";
  }

  // ── トラックパッドモード（仮想カーソル） ──────────────────────────
  const TP_HOLD_MS = 350; // 長押しでドラッグ開始
  const TP_TAP_MS = 300;
  const TP_SLOP_PX = 6;
  const tp = {
    on: false,
    cursor: null, // { x, y }（client 座標）
    el: null,
    active: null, // { id, last:{x,y,t}, t0, moved, holdTimer, dragging }
    gestureTap: null, // { t0, starts: Map, moved }
    lastTapAt: 0,
  };

  function tpEnsureCursor() {
    if (!tp.el) {
      tp.el = document.createElement("div");
      tp.el.id = "virtual-cursor";
      tp.el.setAttribute("aria-hidden", "true");
      tp.el.innerHTML =
        '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2 L3 18 L7.5 14 L10.5 20.5 L13.2 19.3 L10.3 12.9 L16.5 12.9 Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';
      document.body.appendChild(tp.el);
    }
    if (!tp.cursor) {
      const r = svg()?.getBoundingClientRect();
      tp.cursor = r
        ? { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        : { x: innerWidth / 2, y: innerHeight / 2 };
    }
    tpClampAndDraw();
  }

  function tpClampAndDraw() {
    const r = svg()?.getBoundingClientRect();
    if (r && tp.cursor) {
      tp.cursor.x = Math.min(r.right - 1, Math.max(r.left, tp.cursor.x));
      tp.cursor.y = Math.min(r.bottom - 1, Math.max(r.top, tp.cursor.y));
    }
    if (tp.el && tp.cursor) {
      tp.el.style.transform = `translate(${tp.cursor.x}px, ${tp.cursor.y}px)`;
    }
  }

  window.setTrackpadMode = (on) => {
    tp.on = !!on;
    document.documentElement.classList.toggle("trackpad-mode", tp.on);
    if (tp.on) tpEnsureCursor();
  };
  window.isTrackpadMode = () => tp.on;
  // ウィンドウやキャンバスの大きさが変わったらカーソルをはみ出させない
  window.addEventListener("resize", () => tp.on && tpClampAndDraw());

  function tpFire(type, buttons) {
    fire(type, tp.cursor.x, tp.cursor.y, null, mods({}), buttons);
  }

  function tpDown(e) {
    const now = Date.now();
    if (pointers.size === 1) {
      tpEnsureCursor();
      tp.active = {
        id: e.pointerId,
        last: { x: e.clientX, y: e.clientY, t: now },
        t0: now,
        moved: 0,
        dragging: false,
        holdTimer: setTimeout(() => {
          const a = tp.active;
          if (!a || a.dragging || a.moved > TP_SLOP_PX) return;
          a.dragging = true;
          tp.el?.classList.add("pressed");
          navigator.vibrate?.(10);
          tpFire("mousedown", 1);
        }, TP_HOLD_MS),
      };
      mode = "tp-single";
      return;
    }
    if (pointers.size === 2 && tp.active && !tp.active.dragging) {
      clearTimeout(tp.active.holdTimer);
      tp.active = null;
      startGesture();
      tp.gestureTap = {
        t0: now,
        starts: new Map([...pointers].map(([id, p]) => [id, { ...p }])),
        moved: false,
      };
    }
    // ドラッグ中に増えた指は無視
  }

  function tpMove(e) {
    if (mode === "gesture") {
      const g = tp.gestureTap;
      const st = g?.starts.get(e.pointerId);
      if (g && st && Math.hypot(e.clientX - st.x, e.clientY - st.y) > TP_SLOP_PX) g.moved = true;
      updateGesture();
      return;
    }
    const a = tp.active;
    if (!a || e.pointerId !== a.id) return;
    const now = Date.now();
    const dx = e.clientX - a.last.x;
    const dy = e.clientY - a.last.y;
    const dt = Math.max(1, now - a.last.t);
    a.last = { x: e.clientX, y: e.clientY, t: now };
    a.moved += Math.hypot(dx, dy);
    if (a.moved > TP_SLOP_PX && !a.dragging) clearTimeout(a.holdTimer);
    // ゆっくり動かすと細かく、速く動かすと大きく進む（トラックパッドの加速）
    const speed = Math.hypot(dx, dy) / dt; // px/ms
    const gain = 1 + Math.min(2, speed * 0.9);
    tp.cursor.x += dx * gain;
    tp.cursor.y += dy * gain;
    tpClampAndDraw();
    tpFire("mousemove", a.dragging ? 1 : 0);
  }

  function tpUp(e) {
    const now = Date.now();
    const a = tp.active;
    if (a && e.pointerId === a.id) {
      clearTimeout(a.holdTimer);
      tp.active = null;
      if (a.dragging) {
        tp.el?.classList.remove("pressed");
        tpFire("mouseup", 0);
      } else if (e.type !== "pointercancel" && a.moved <= TP_SLOP_PX && now - a.t0 < TP_TAP_MS) {
        tpFire("mousedown", 1);
        tpFire("mouseup", 0);
        if (now - tp.lastTapAt < DBL_TAP_MS) {
          tp.lastTapAt = 0;
          tpFire("dblclick", 0);
        } else {
          tp.lastTapAt = now;
        }
      }
    }
    if ((mode === "gesture" || mode === "gesture-tail") && !pointers.size) {
      const g = tp.gestureTap;
      tp.gestureTap = null;
      // 2本指で軽くタップ → 右クリック（コンテキストメニュー）
      if (g && !g.moved && now - g.t0 < TP_TAP_MS && !zoomChanged) {
        tpFire("contextmenu", 0);
      }
      if (zoomChanged) scheduleViewportFrame();
    }
    if (!pointers.size) endAll();
    else if (mode === "gesture" && pointers.size < 2) mode = "gesture-tail";
  }

  function onPointerDown(e) {
    if (e.pointerType === "mouse") {
      setTouchUiFromPointer(e);
      return;
    }
    const s = svg();
    if (!s || !s.contains(e.target)) return;
    setTouchUiFromPointer(e);
    lastTouchAt = Date.now();
    // 互換 mouse イベント・テキスト選択・長押しメニュー等を抑止
    e.preventDefault();
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (tp.on && e.pointerType === "touch") return tpDown(e);

    // ペンは誤タッチの2本目を考えなくてよいので即確定
    if (e.pointerType === "pen" && pointers.size === 1) {
      primaryId = e.pointerId;
      mode = "single";
      fire("mousedown", e.clientX, e.clientY, e.target, mods(e), 1);
      return;
    }

    if (pointers.size === 1) {
      primaryId = e.pointerId;
      mode = "pending";
      pending = {
        x: e.clientX,
        y: e.clientY,
        target: e.target,
        mods: mods(e),
        timer: setTimeout(() => {
          if (mode === "pending" && pending) {
            const p = pointers.get(primaryId);
            commitSingle(p ? p.x : pending.x, p ? p.y : pending.y);
          }
        }, COMMIT_DELAY_MS),
      };
      return;
    }

    if (pointers.size === 2 && mode === "pending") {
      clearTimeout(pending.timer);
      pending = null;
      startGesture();
    }
    // 1本指操作の確定後に増えた指は無視（作図を途中で壊さない）
  }

  function onPointerMove(e) {
    if (e.pointerType === "mouse" || !pointers.has(e.pointerId)) return;
    e.preventDefault();
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (tp.on && e.pointerType === "touch") return tpMove(e);
    if (mode === "pending" && e.pointerId === primaryId && pending) {
      if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) >= COMMIT_MOVE_PX) {
        commitSingle(e.clientX, e.clientY);
      }
    } else if (mode === "single" && e.pointerId === primaryId) {
      fire("mousemove", e.clientX, e.clientY, null, mods(e), 1);
    } else if (mode === "gesture") {
      updateGesture();
    }
  }

  function onPointerUp(e) {
    if (e.pointerType === "mouse" || !pointers.has(e.pointerId)) return;
    e.preventDefault();
    const cancelled = e.type === "pointercancel";
    pointers.delete(e.pointerId);
    lastTouchAt = Date.now();
    if (tp.on && e.pointerType === "touch") return tpUp(e);

    if (mode === "pending" && e.pointerId === primaryId && pending) {
      // 動かさずに離した → タップ
      const p = pending;
      clearTimeout(p.timer);
      pending = null;
      mode = "idle";
      if (cancelled) return endAll();
      fire("mousedown", p.x, p.y, p.target, p.mods, 1);
      fire("mouseup", p.x, p.y, null, p.mods, 0);
      const now = Date.now();
      if (
        lastTap &&
        now - lastTap.t < DBL_TAP_MS &&
        Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < DBL_TAP_PX
      ) {
        lastTap = null;
        fire("dblclick", p.x, p.y, null, p.mods, 0);
      } else {
        lastTap = { t: now, x: p.x, y: p.y };
      }
      return endAll();
    }

    if (mode === "single" && e.pointerId === primaryId) {
      lastTap = null;
      fire("mouseup", e.clientX, e.clientY, null, mods(e), 0);
      // 残りの指が全部離れるまで次の操作は始めない
      mode = pointers.size ? "gesture-tail" : "idle";
      if (!pointers.size) endAll();
      return;
    }

    if (mode === "gesture") {
      if (pointers.size < 2) gesture = null;
      if (!pointers.size) {
        endAll();
        if (zoomChanged) scheduleViewportFrame();
      } else {
        mode = "gesture-tail"; // 1本残っても作図は始めない
      }
      return;
    }

    if (!pointers.size) endAll();
  }

  // タッチ直後のネイティブ dblclick は合成 dblclick と二重になるので捨てる
  function onNativeDblClick(e) {
    if (!e.isTrusted) return;
    if (Date.now() - lastTouchAt > SUPPRESS_NATIVE_DBL_MS) return;
    const s = svg();
    if (s && s.contains(e.target)) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  }

  document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: false });
  document.addEventListener("pointermove", onPointerMove, { capture: true, passive: false });
  document.addEventListener("pointerup", onPointerUp, { capture: true, passive: false });
  document.addEventListener("pointercancel", onPointerUp, { capture: true, passive: false });
  document.addEventListener("dblclick", onNativeDblClick, true);
  // iOS Safari: ページ全体のピンチ拡大を止める（キャンバスのピンチはこちらで処理）
  document.addEventListener("gesturestart", (e) => e.preventDefault());
})();
