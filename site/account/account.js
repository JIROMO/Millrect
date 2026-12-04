"use strict";

// 会員ページ（/account/）。API は /app/js/account-client.js（MillrectAccount）経由。
(function () {
  const A = window.MillrectAccount;
  const main = document.getElementById("main");

  const lang = (() => {
    try {
      const v = localStorage.getItem("millrect-locale");
      if (v) return v.startsWith("en") ? "en" : "ja";
    } catch (_) {
      /* noop */
    }
    return (navigator.language || "ja").startsWith("ja") ? "ja" : "en";
  })();
  document.documentElement.lang = lang;

  const M = {
    ja: {
      title: "会員ページ",
      loading: "読み込み中…",
      backToApp: "アプリに戻る",
      loginTitle: "ログイン",
      loginLead: "メールアドレスに届く 6 桁のコードでログインします。初めての方はそのまま会員登録になります。",
      email: "メールアドレス",
      sendCode: "確認コードを送る",
      code: "確認コード（6 桁）",
      verify: "確認する",
      or: "または",
      passkeyLogin: "パスキーでログイン",
      codeSent: "{email} にコードを送りました。10 分以内に入力してください。",
      account: "アカウント",
      changeEmail: "メールアドレスを変更",
      newEmail: "新しいメールアドレス",
      emailChanged: "メールアドレスを変更しました。",
      passkeys: "パスキー",
      passkeysLead: "パスキーを登録すると、Face ID・Touch ID・Windows Hello などでログインできます。",
      addPasskey: "この端末にパスキーを追加",
      noPasskeys: "まだ登録されていません。",
      remove: "削除",
      confirmRemovePasskey: "パスキー「{name}」を削除しますか？",
      created: "登録 {date}",
      lastUsed: "最終使用 {date}",
      storage: "クラウドの使用量",
      storageLine: "{used} / {limit}（{projects} プロジェクト / 上限 {maxProjects}）",
      storageLineUnlimited: "{used}（{projects} プロジェクト / 無制限）",
      unlimited: "無制限",
      plan: "プラン: {plan}",
      export: "データのエクスポート",
      exportLead: "クラウドに保存したすべてのプロジェクトを 1 つの JSON ファイルでダウンロードします。",
      exportButton: "エクスポート",
      logout: "ログアウト",
      danger: "退会",
      deleteLead: "アカウントとクラウドに保存したすべてのプロジェクトを削除します。元に戻せません。各端末のブラウザに保存されたプロジェクトは残ります。",
      deleteConfirmLabel: "確認のため、メールアドレス {email} を入力してください",
      deleteButton: "退会する",
      deleted: "退会しました。ご利用ありがとうございました。",
      errSend: "メールを送れませんでした。",
      errTooMany: "送信回数が多すぎます。数分待ってからお試しください。",
      errCode: "コードが正しくありません。",
      errExpired: "コードの有効期限が切れました。もう一度送ってください。",
      errLocked: "入力回数が上限に達しました。もう一度コードを送ってください。",
      errInUse: "このメールアドレスは既に使われています。",
      errPasskey: "パスキーの操作に失敗しました。",
      errGeneric: "エラーが発生しました: {message}",
      unavailable: "この環境ではアカウント機能を使えません。",
      free: "無料",
    },
    en: {
      title: "Account",
      loading: "Loading…",
      backToApp: "Back to the app",
      loginTitle: "Sign in",
      loginLead: "Sign in with a 6-digit code sent to your email. New addresses are signed up automatically.",
      email: "Email",
      sendCode: "Send code",
      code: "Code (6 digits)",
      verify: "Verify",
      or: "or",
      passkeyLogin: "Sign in with a passkey",
      codeSent: "We sent a code to {email}. Enter it within 10 minutes.",
      account: "Account",
      changeEmail: "Change email address",
      newEmail: "New email address",
      emailChanged: "Your email address was changed.",
      passkeys: "Passkeys",
      passkeysLead: "With a passkey you can sign in using Face ID, Touch ID, Windows Hello and similar.",
      addPasskey: "Add a passkey on this device",
      noPasskeys: "No passkeys yet.",
      remove: "Remove",
      confirmRemovePasskey: "Remove the passkey \"{name}\"?",
      created: "Added {date}",
      lastUsed: "Last used {date}",
      storage: "Cloud storage",
      storageLine: "{used} of {limit} ({projects} projects / max {maxProjects})",
      storageLineUnlimited: "{used} ({projects} projects / unlimited)",
      unlimited: "Unlimited",
      plan: "Plan: {plan}",
      export: "Export your data",
      exportLead: "Download every project saved in the cloud as a single JSON file.",
      exportButton: "Export",
      logout: "Sign out",
      danger: "Delete account",
      deleteLead: "Deletes your account and every project saved in the cloud. This can't be undone. Projects saved in each device's browser stay there.",
      deleteConfirmLabel: "To confirm, type your email address {email}",
      deleteButton: "Delete my account",
      deleted: "Your account was deleted. Thanks for using Millrect.",
      errSend: "Could not send the email.",
      errTooMany: "Too many requests. Please wait a few minutes.",
      errCode: "The code is incorrect.",
      errExpired: "The code expired. Please request a new one.",
      errLocked: "Too many attempts. Please request a new code.",
      errInUse: "This email address is already in use.",
      errPasskey: "The passkey operation failed.",
      errGeneric: "Something went wrong: {message}",
      unavailable: "Accounts aren't available in this environment.",
      free: "Free",
    },
  }[lang];

  const t = (key, vars = {}) => (M[key] || key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const fmtBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
  const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(lang === "ja" ? "ja-JP" : "en-US") : "");
  const codeError = (e) =>
    e.reason === "expired" ? t("errExpired") : e.reason === "locked" ? t("errLocked") : e.status === 409 ? t("errInUse") : t("errCode");

  document.title = `Millrect — ${t("title")}`;
  document.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));

  // メール → コードの 2 段フォーム（ログインとメールアドレス変更で共用）
  function codeFlow(root, { start, verify, label, onDone }) {
    root.innerHTML = `
      <form class="stack" data-step="email">
        <label>${esc(label)}<input type="email" name="email" required autocomplete="username webauthn" inputmode="email"></label>
        <button type="submit" class="primary">${t("sendCode")}</button>
      </form>
      <form class="stack" data-step="code" hidden>
        <label>${t("code")}<input name="code" class="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required></label>
        <button type="submit" class="primary">${t("verify")}</button>
      </form>
      <p class="status" role="status"></p>`;
    const [f1, f2] = root.querySelectorAll("form");
    const status = root.querySelector(".status");
    let email = "";
    f1.addEventListener("submit", async (e) => {
      e.preventDefault();
      email = f1.email.value.trim();
      f1.querySelector("button").disabled = true;
      try {
        await start(email);
        f1.hidden = true;
        f2.hidden = false;
        status.textContent = t("codeSent", { email });
        f2.code.focus();
      } catch (err) {
        status.textContent = err.status === 429 ? t("errTooMany") : err.status === 409 ? t("errInUse") : t("errSend");
      } finally {
        f1.querySelector("button").disabled = false;
      }
    });
    f2.addEventListener("submit", async (e) => {
      e.preventDefault();
      f2.querySelector("button").disabled = true;
      try {
        await verify(email, f2.code.value);
        onDone(email);
      } catch (err) {
        status.textContent = codeError(err);
      } finally {
        f2.querySelector("button").disabled = false;
      }
    });
  }

  function renderLogin() {
    main.innerHTML = `
      <section class="card">
        <h1>${t("loginTitle")}</h1>
        <p class="muted">${t("loginLead")}</p>
        <div id="login-flow"></div>
        ${
          A.passkeySupported()
            ? `<div class="divider"><span>${t("or")}</span></div>
               <button type="button" class="secondary wide" id="passkey-login">${t("passkeyLogin")}</button>
               <p class="status" id="passkey-status" role="status"></p>`
            : ""
        }
      </section>`;
    codeFlow(main.querySelector("#login-flow"), {
      label: t("email"),
      start: (email) => A.startEmail(email),
      verify: (email, code) => A.verifyEmail(email, code),
      onDone: load,
    });
    main.querySelector("#passkey-login")?.addEventListener("click", async () => {
      try {
        await A.passkeyLogin();
        load();
      } catch (err) {
        if (err?.name === "NotAllowedError" || err?.name === "AbortError") return;
        main.querySelector("#passkey-status").textContent = err.status ? err.message : t("errPasskey");
      }
    });
  }

  function render(me) {
    const { user, passkeys, usage } = me;
    const limits = usage?.limits;
    const unlimited = !!limits?.unlimited;
    const pct = limits && !unlimited ? Math.min(100, (usage.bytes / limits.storageBytes) * 100) : 0;
    main.innerHTML = `
      <h1 class="page-title">${t("title")}</h1>

      <section class="card">
        <h2>${t("account")}</h2>
        <p class="email">${esc(user.email)}</p>
        <p class="muted small">${t("plan", { plan: user.plan === "free" ? t("free") : user.plan === "unlimited" ? t("unlimited") : esc(user.plan) })}</p>
        <details>
          <summary>${t("changeEmail")}</summary>
          <div id="email-flow"></div>
        </details>
      </section>

      <section class="card">
        <h2>${t("storage")}</h2>
        ${
          unlimited
            ? `<p class="muted small">${t("storageLineUnlimited", { used: fmtBytes(usage.bytes), projects: usage.projects })}</p>`
            : limits
            ? `<div class="meter"><span data-pct="${pct.toFixed(1)}"></span></div>
               <p class="muted small">${t("storageLine", {
                 used: fmtBytes(usage.bytes),
                 limit: fmtBytes(limits.storageBytes),
                 projects: usage.projects,
                 maxProjects: limits.maxProjects,
               })}</p>`
            : ""
        }
      </section>

      <section class="card">
        <h2>${t("passkeys")}</h2>
        <p class="muted">${t("passkeysLead")}</p>
        <ul class="passkeys">
          ${
            passkeys.length
              ? passkeys
                  .map(
                    (k) => `<li>
                  <div><strong>${esc(k.name)}</strong>
                  <span class="muted small">${t("created", { date: fmtDate(k.created_at) })}${
                    k.last_used_at ? ` · ${t("lastUsed", { date: fmtDate(k.last_used_at) })}` : ""
                  }</span></div>
                  <button type="button" class="link danger" data-remove="${esc(k.id)}" data-name="${esc(k.name)}">${t("remove")}</button>
                </li>`,
                  )
                  .join("")
              : `<li class="muted">${t("noPasskeys")}</li>`
          }
        </ul>
        ${A.passkeySupported() ? `<button type="button" class="secondary" id="add-passkey">${t("addPasskey")}</button>` : ""}
        <p class="status" id="passkey-status" role="status"></p>
      </section>

      <section class="card">
        <h2>${t("export")}</h2>
        <p class="muted">${t("exportLead")}</p>
        <a class="button secondary" href="/api/account/export" download>${t("exportButton")}</a>
      </section>

      <section class="card">
        <button type="button" class="secondary" id="logout">${t("logout")}</button>
      </section>

      <section class="card danger-zone">
        <h2>${t("danger")}</h2>
        <p class="muted">${t("deleteLead")}</p>
        <form class="stack" id="delete-form">
          <label>${t("deleteConfirmLabel", { email: esc(user.email) })}<input type="email" name="email" required autocomplete="off"></label>
          <button type="submit" class="danger-button">${t("deleteButton")}</button>
        </form>
        <p class="status" id="delete-status" role="status"></p>
      </section>`;

    // CSP で style 属性を禁じているので、幅は CSSOM で設定する
    main.querySelectorAll("[data-pct]").forEach((el) => (el.style.width = `${el.dataset.pct}%`));

    codeFlow(main.querySelector("#email-flow"), {
      label: t("newEmail"),
      start: (email) => A.changeEmailStart(email),
      verify: (email, code) => A.changeEmailVerify(email, code),
      onDone: () => {
        alert(t("emailChanged"));
        load();
      },
    });

    const pkStatus = main.querySelector("#passkey-status");
    main.querySelector("#add-passkey")?.addEventListener("click", async () => {
      try {
        await A.passkeyRegister();
        load();
      } catch (err) {
        if (err?.name === "NotAllowedError" || err?.name === "AbortError") return;
        pkStatus.textContent = err?.name === "InvalidStateError" ? "" : t("errPasskey");
      }
    });
    main.querySelectorAll("[data-remove]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        if (!confirm(t("confirmRemovePasskey", { name: btn.dataset.name }))) return;
        try {
          await A.deletePasskey(btn.dataset.remove);
          load();
        } catch (err) {
          pkStatus.textContent = t("errGeneric", { message: err.message });
        }
      }),
    );
    main.querySelector("#logout").addEventListener("click", async () => {
      await A.logout().catch(() => {});
      load();
    });
    const del = main.querySelector("#delete-form");
    del.addEventListener("submit", async (e) => {
      e.preventDefault();
      const status = main.querySelector("#delete-status");
      if (del.email.value.trim().toLowerCase() !== user.email) {
        status.textContent = t("deleteConfirmLabel", { email: user.email });
        return;
      }
      del.querySelector("button").disabled = true;
      try {
        await A.deleteAccount(del.email.value.trim());
        main.innerHTML = `<section class="card"><p>${t("deleted")}</p><a class="button secondary" href="/app/">${t("backToApp")}</a></section>`;
      } catch (err) {
        status.textContent = t("errGeneric", { message: err.message });
        del.querySelector("button").disabled = false;
      }
    });
  }

  async function load() {
    try {
      const me = await A.me();
      if (me === undefined) {
        main.innerHTML = `<section class="card"><p>${t("unavailable")}</p></section>`;
        return;
      }
      if (!me) renderLogin();
      else render(me);
    } catch (err) {
      main.innerHTML = `<section class="card"><p>${esc(t("errGeneric", { message: err.message }))}</p></section>`;
    }
  }

  load();
})();
