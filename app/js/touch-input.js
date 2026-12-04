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

  function mods(e) {
    return {
      shiftKey: !!e.shiftKey,
      altKey: !!e.altKey,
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
    gesture = {
      mid0: { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top },
      dist0: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      zoom0: st.zoom,
      panX0: st.panX,
      panY0: st.panY,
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
    const nz = Math.max(0.2, Math.min(50, gesture.zoom0 * (dist / gesture.dist0)));
    // 開始時に2本指の中点の下にあった点を、いまの中点の下に保つ
    const cx = (gesture.mid0.x - gesture.panX0) / gesture.zoom0;
    const cy = (gesture.mid0.y - gesture.panY0) / gesture.zoom0;
    if (Math.abs(nz - st.zoom) > 1e-6) zoomChanged = true;
    st.zoom = nz;
    st.panX = mid.x - cx * nz;
    st.panY = mid.y - cy * nz;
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
    if (pending) clearTimeout(pending.timer);
    pending = null;
    gesture = null;
    primaryId = null;
    mode = "idle";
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
