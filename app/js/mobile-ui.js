// ── スマホ用 UI（幅 767px 以下） ──────────────────────────────────
// 右パネル（#sidebar-right）をそのまま「下から出るシート」として使い、画面下の
// #mobile-bar から 属性 / レイヤー / ページ を切り替えて開く。ツール列（#tools-float）は
// スマホの間だけ下部バーへ付け替える（複製ではなく実ノードの移動なので、既存の
// クリックハンドラや選択状態がそのまま生きる）。見た目は app.css の
// `@media (max-width: 767px)` と html.mobile-ui / html.mobile-sheet-open で切り替える。

(function () {
  const MOBILE_MQ = "(max-width: 767px)";
  const root = document.documentElement;
  let toolsAnchor = null;
  let currentSheet = null;

  function mobileBar() {
    return document.getElementById("mobile-bar");
  }

  function setSheet(name) {
    currentSheet = name || null;
    root.classList.toggle("mobile-sheet-open", !!currentSheet);
    if (currentSheet) root.dataset.mobileSheet = currentSheet;
    else delete root.dataset.mobileSheet;
    // レイヤー / ページは既存のタブ切替をそのまま使う
    if (currentSheet === "layers" || currentSheet === "pages") {
      document
        .querySelector(`#sidebar-right .panel-tab[data-tab="${currentSheet}"]`)
        ?.click();
    }
    mobileBar()
      ?.querySelectorAll("[data-mobile-sheet]")
      .forEach((b) =>
        b.setAttribute("aria-pressed", String(b.dataset.mobileSheet === currentSheet)),
      );
  }

  // ツール列を下部バーへ移す／元の位置へ戻す
  function mountTools(on) {
    const tools = document.getElementById("tools-float");
    const strip = document.getElementById("mobile-toolstrip");
    if (!tools || !strip) return;
    if (on && !toolsAnchor) {
      toolsAnchor = document.createComment("tools-float-anchor");
      tools.after(toolsAnchor);
      strip.append(tools);
    } else if (!on && toolsAnchor) {
      toolsAnchor.replaceWith(tools);
      toolsAnchor = null;
    }
  }

  function applyMode(isMobile, { refit = true } = {}) {
    root.classList.toggle("mobile-ui", isMobile);
    mountTools(isMobile);
    if (!isMobile) setSheet(null);
    // 幅の切替でキャンバスの大きさが変わるので、用紙を画面に合わせ直す。
    // 初回はプロジェクト復元側（ui.js）が fitPage するのでここではしない
    if (refit && typeof fitPage === "function") {
      try {
        fitPage();
      } catch (_) {
        /* ページ未読込 */
      }
    }
    if (typeof render === "function") render();
  }

  const IS_APPLE = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || "");
  const PREF_KEY = "millrect.mobile.toggles";

  function loadPrefs() {
    try {
      return JSON.parse(localStorage.getItem(PREF_KEY) || "{}") || {};
    } catch (_) {
      return {};
    }
  }

  // カーソル（トラックパッド操作）/ キー列 の ON/OFF。端末ごとに覚えておく
  function setToggle(name, on, { save = true } = {}) {
    mobileBar()
      ?.querySelector(`[data-mobile-toggle="${name}"]`)
      ?.setAttribute("aria-pressed", String(!!on));
    if (name === "trackpad") window.setTrackpadMode?.(on);
    if (name === "keys") root.classList.toggle("mobile-keys-open", !!on);
    if (save) {
      const prefs = loadPrefs();
      prefs[name] = !!on;
      try {
        localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
      } catch (_) {
        /* private mode など */
      }
    }
    // キー列の開閉でキャンバスの高さが変わる
    if (name === "keys" && typeof render === "function") render();
  }

  // 簡易キーボード: 既存のショートカット処理（ui.js / interaction.js の keydown）へ
  // 合成 KeyboardEvent を送るだけ。⌘ は Apple 端末なら metaKey、それ以外は ctrlKey
  function sendKey(key, withMod) {
    const sticky = window.getStickyModifiers?.() || {};
    const init = {
      key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      bubbles: true,
      cancelable: true,
      shiftKey: !!sticky.shiftKey,
      altKey: !!sticky.altKey,
      metaKey: withMod && IS_APPLE,
      ctrlKey: withMod && !IS_APPLE,
    };
    document.body.dispatchEvent(new KeyboardEvent("keydown", init));
    document.body.dispatchEvent(new KeyboardEvent("keyup", init));
  }

  // ── Shift / Option ボタン ───────────────────────────────────────
  //   押さえている間だけ効く（左手の親指で押さえて右手でドラッグ、など）
  //   短くタップするとオン／オフを切り替え（押しっぱなしにしなくても効く）
  const MOD_TAP_MS = 250;
  const modHolds = new Map(); // pointerId → { btn, t0, latched }

  function setMod(btn, on) {
    btn.setAttribute("aria-pressed", String(!!on));
    window.setStickyModifier?.(btn.dataset.mobileMod, !!on);
  }

  function onModDown(e) {
    const btn = e.target.closest?.("[data-mobile-mod]");
    if (!btn) return;
    e.preventDefault(); // フォーカス移動・互換 mouse イベントを抑止
    modHolds.set(e.pointerId, {
      btn,
      t0: Date.now(),
      latched: btn.getAttribute("aria-pressed") === "true",
    });
    btn.classList.add("held");
    setMod(btn, true);
    try {
      btn.setPointerCapture(e.pointerId);
    } catch (_) {
      /* 非対応環境 */
    }
  }

  function onModUp(e) {
    const h = modHolds.get(e.pointerId);
    if (!h) return;
    modHolds.delete(e.pointerId);
    h.btn.classList.remove("held");
    h.btn.dataset.modPointer = "1"; // 直後の click で二重に切り替えない
    const tapped = e.type !== "pointercancel" && Date.now() - h.t0 < MOD_TAP_MS;
    // 短いタップ → 元の状態を反転して固定 / 長押し → 押す前の状態に戻す
    setMod(h.btn, tapped ? !h.latched : h.latched);
  }

  function onBarClick(e) {
    const btn = e.target.closest("button");
    if (!btn || !mobileBar()?.contains(btn)) return;
    if (btn.dataset.mobileSheet) {
      setSheet(currentSheet === btn.dataset.mobileSheet ? null : btn.dataset.mobileSheet);
      return;
    }
    if (btn.dataset.mobileToggle) {
      const on = btn.getAttribute("aria-pressed") !== "true";
      setToggle(btn.dataset.mobileToggle, on);
      return;
    }
    if (btn.dataset.key) {
      sendKey(btn.dataset.key, btn.dataset.keyMod === "1");
      return;
    }
    if (btn.dataset.mobileMod) {
      // 指での操作は pointerdown/up 側で処理済み。キーボード操作などの click だけ切替
      if (btn.dataset.modPointer === "1") {
        delete btn.dataset.modPointer;
        return;
      }
      setMod(btn, btn.getAttribute("aria-pressed") !== "true");
      return;
    }
    if (btn.dataset.mobileAction === "undo") document.getElementById("btn-undo")?.click();
    if (btn.dataset.mobileAction === "redo") document.getElementById("btn-redo")?.click();
  }

  function init() {
    const bar = mobileBar();
    if (!bar) return;
    bar.addEventListener("click", onBarClick);
    bar.addEventListener("pointerdown", onModDown);
    bar.addEventListener("pointerup", onModUp);
    bar.addEventListener("pointercancel", onModUp);
    // シートを開いたままキャンバスを触ったら閉じる（描画はそのまま続く）
    document.getElementById("main-svg")?.addEventListener(
      "pointerdown",
      () => {
        if (currentSheet) setSheet(null);
      },
      true,
    );
    if (window.lucide) window.lucide.createIcons({ nameAttr: "data-lucide", nodes: [bar] });
    const mq = window.matchMedia(MOBILE_MQ);
    mq.addEventListener("change", () => applyMode(mq.matches));
    applyMode(mq.matches, { refit: false });
    const prefs = loadPrefs();
    if (prefs.trackpad) setToggle("trackpad", true, { save: false });
    if (prefs.keys) setToggle("keys", true, { save: false });
  }

  window.closeMobileSheet = () => setSheet(null);

  // ── iOS: キーボードで押し上げられた画面を元に戻す ──────────────────
  // body は overflow:hidden でも、iOS は入力欄にフォーカスするとキーボードを避けるため
  // 文書全体を上へスクロールする。ログインダイアログのように入力中に要素が閉じると
  // そのスクロールが残り、ツールバーとタブが画面上端（ステータスバーの下）へ潜ったままになる。
  // 入力が終わった時点で文書のスクロールを 0 に戻す。
  const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
  function editingNow() {
    const a = document.activeElement;
    return !!(a && a !== document.body && a.matches?.(EDITABLE));
  }
  function resetDocScroll() {
    if (editingNow()) return;
    const se = document.scrollingElement || document.documentElement;
    if (window.scrollX || window.scrollY || se.scrollTop || document.body.scrollTop) {
      window.scrollTo(0, 0);
      se.scrollTop = 0;
      document.body.scrollTop = 0;
    }
  }
  document.addEventListener("focusout", () => {
    // フォーカス移動先が決まってから判定し、キーボードが閉じるアニメーション後にも念押しする
    setTimeout(resetDocScroll, 0);
    setTimeout(resetDocScroll, 350);
  });
  window.visualViewport?.addEventListener("resize", () => setTimeout(resetDocScroll, 0));
  window.addEventListener("pageshow", resetDocScroll);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) resetDocScroll();
  });

  // ツール列やキャンバスは Web Component の connectedCallback で作られるため、
  // DOM 構築後に配線する
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
