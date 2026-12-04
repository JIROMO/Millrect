"use strict";

// 新機能のお知らせ。アプリを開いた人に 1 回だけモーダルで出す。
// 次のお知らせを出すときは WHATS_NEW.id を変えて items と文言（locales の whatsNew.*）を差し替える。
// 期限（until）を過ぎたら出さない（しばらく開いていなかった人に古いお知らせを見せないため）。

(function () {
  const WHATS_NEW = {
    id: "2026-12-mobile-sync",
    until: "2027-02-01",
    items: [
      { icon: "smartphone", key: "mobile", doc: "devices.html#touch" },
      { icon: "cloud", key: "sync", doc: "devices.html#sync" },
      { icon: "user-round", key: "account", doc: "devices.html#account" },
    ],
  };
  const SEEN_KEY = "millrect.whatsNew.seen";

  function alreadySeen() {
    try {
      return localStorage.getItem(SEEN_KEY) === WHATS_NEW.id;
    } catch (_) {
      return true; // 記録できない環境では毎回出てしまうので出さない
    }
  }
  function markSeen() {
    try {
      localStorage.setItem(SEEN_KEY, WHATS_NEW.id);
    } catch (_) {
      /* noop */
    }
  }

  function shouldShow() {
    if (alreadySeen()) return false;
    if (Date.now() >= Date.parse(WHATS_NEW.until)) return false;
    // ドキュメント用スクリーンショットなど自動操作のときは出さない
    if (navigator.webdriver) return false;
    // Web 版だけ（デスクトップ版は会員機能が無い）
    if (!/^https?:$/.test(location.protocol)) return false;
    return true;
  }

  function docsBase() {
    const en = typeof getLocale === "function" && getLocale() === "en";
    return en ? "/docs/en/" : "/docs/";
  }

  function busy() {
    // 起動中、または他のダイアログが開いている間は待つ
    const loader = document.getElementById("boot-loading");
    if (loader && !loader.classList.contains("hidden")) return true;
    return !!document.querySelector(
      "#startup-overlay, #project-actions-overlay, #feedback-overlay, #account-overlay, #whats-new-overlay",
    );
  }

  function show() {
    const status = typeof getCloudSyncStatus === "function" ? getCloudSyncStatus() : null;
    const canSignIn = !!(status && status.available && !status.user && typeof showLoginDialog === "function");
    const base = docsBase();
    const overlay = document.createElement("div");
    overlay.id = "whats-new-overlay";
    overlay.className = "feedback-overlay";
    overlay.innerHTML = `<div id="whats-new-dialog" role="dialog" aria-modal="true" aria-labelledby="whats-new-title">
      <div class="pl-header">
        <h2 id="whats-new-title">${t("whatsNew.title")}</h2>
        <button type="button" class="pl-btn-close" aria-label="${t("whatsNew.close")}">✕</button>
      </div>
      <p class="pl-subtitle">${t("whatsNew.lead")}</p>
      <ul class="whats-new-list">
        ${WHATS_NEW.items
          .map(
            (it) => `<li>
          <span class="whats-new-icon"><i data-lucide="${it.icon}"></i></span>
          <div>
            <h3>${t(`whatsNew.${it.key}.title`)}</h3>
            <p>${t(`whatsNew.${it.key}.body`)}</p>
            <a href="${base}${it.doc}" target="_blank" rel="noopener">${t("whatsNew.more")}</a>
          </div>
        </li>`,
          )
          .join("")}
      </ul>
      <div class="feedback-actions">
        ${canSignIn ? `<button type="button" class="pl-btn-secondary" id="whats-new-signin">${t("whatsNew.signIn")}</button>` : ""}
        <button type="button" class="startup-primary" id="whats-new-ok">${t("whatsNew.ok")}</button>
      </div>
    </div>`;
    document.body.appendChild(overlay);
    if (window.lucide) window.lucide.createIcons();
    markSeen();

    const close = () => overlay.remove();
    overlay.querySelector(".pl-btn-close").addEventListener("click", close);
    overlay.querySelector("#whats-new-ok").addEventListener("click", close);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    overlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
    });
    overlay.querySelector("#whats-new-signin")?.addEventListener("click", () => {
      close();
      showLoginDialog();
    });
    overlay.querySelector("#whats-new-ok").focus();
  }

  function schedule(triesLeft) {
    setTimeout(() => {
      if (!shouldShow()) return;
      if (busy()) {
        if (triesLeft > 0) schedule(triesLeft - 1);
        return;
      }
      show();
    }, 1500);
  }

  window.showWhatsNew = show; // 手動確認用
  window.addEventListener("load", () => {
    if (shouldShow()) schedule(40);
  });
})();
