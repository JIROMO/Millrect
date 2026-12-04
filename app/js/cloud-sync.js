"use strict";

// ── 任意ログイン + プロジェクトのクラウド同期 ──────────────────────────────
// ログインしなくても全機能使える。ログインすると、プロジェクトごとに保存先を選べる:
//   ・ブラウザのみ … これまで通り、この端末のブラウザ（IndexedDB）だけに保存
//   ・クラウド     … ブラウザに保存したうえで、サーバーにも保存して他の端末と同期
//
// 「どのプロジェクトがクラウドか」はこの端末のメタ情報（localStorage、ユーザーごと）に持つ:
//   meta.projects[id] = { rev, localUpdatedAt }   ← ここにある = クラウド
//   meta.deletes[id]  = rev                       ← クラウドから外す/削除した（サーバーへ未反映）
//   meta.defaultCloud                             ← 新しいプロジェクトをクラウドに保存するか
//   meta.asked                                    ← 初回ログイン時の「既存をクラウドへ？」を聞いたか
//
// 同期（syncNow）は最後に同期した版（rev）と最終編集時刻を比べ、片方だけ変わっていれば
// 上り/下りで反映。両方変わっていたら（オフラインで 2 台が編集）新しい方が元の名前を引き継ぎ、
// もう一方は「（競合コピー）」として別プロジェクトで残す（どちらも失われない）。

(function () {
  const META_PREFIX = "millrect.sync.";
  const SYNC_DEBOUNCE_MS = 4000;
  const SYNC_INTERVAL_MS = 60_000;
  const A = () => window.MillrectAccount;

  const st = {
    available: false, // サーバーに会員 API があるか（静的配信・Electron では false）
    user: null,
    passkeys: [],
    usage: null,
    syncing: false,
    again: false,
    lastSyncAt: null,
    error: null, // { reason, message }
    timer: null,
  };

  // ── メタ情報 ──
  function metaKey() {
    return st.user ? META_PREFIX + st.user.id : null;
  }
  function loadMeta() {
    const empty = { projects: {}, deletes: {}, defaultCloud: true, asked: false };
    const key = metaKey();
    if (!key) return empty;
    try {
      return { ...empty, ...(JSON.parse(localStorage.getItem(key) || "null") || {}) };
    } catch (_) {
      return empty;
    }
  }
  function saveMeta(meta) {
    const key = metaKey();
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(meta));
    } catch (_) {
      /* 容量超過など: 次回同期でやり直せる */
    }
  }

  function commitMeta(ops) {
    const fresh = loadMeta();
    for (const [op, id, v] of ops) {
      if (op === "set") {
        // 同期中に「ブラウザのみ」へ切り替えられていたら、最新の版でサーバーから消す
        if (!fresh.projects[id] && fresh.deletes[id] !== undefined) fresh.deletes[id] = v.rev;
        else fresh.projects[id] = v;
      } else if (op === "del") {
        delete fresh.projects[id];
      } else if (op === "delD" && fresh.deletes[id] === v) {
        delete fresh.deletes[id];
      }
    }
    saveMeta(fresh);
  }

  function isCloudProject(id) {
    return !!(st.user && id && loadMeta().projects[id]);
  }

  // ── 状態通知 ──
  function emit() {
    window.dispatchEvent(new CustomEvent("millrect:sync", { detail: getStatus() }));
  }
  function getStatus() {
    return {
      available: st.available,
      user: st.user,
      syncing: st.syncing,
      lastSyncAt: st.lastSyncAt,
      error: st.error,
      usage: st.usage,
    };
  }

  // ── 開いているプロジェクト ──
  function openProjectIds() {
    const tabs = typeof getProjectTabs === "function" ? getProjectTabs() : [];
    const ids = new Set(tabs.map((t) => t.projectId).filter(Boolean));
    const cur = typeof getCurrentProjectId === "function" ? getCurrentProjectId() : null;
    if (cur) ids.add(cur);
    return ids;
  }

  // 他の端末の変更を、いま表示中のプロジェクトへ反映する（表示位置は保つ）
  function reloadActive(id, data, syncStartedAt) {
    if (typeof getCurrentProjectId !== "function" || getCurrentProjectId() !== id) return;
    // 同期中に手元で編集されていたら上書きしない（次回の同期で競合として扱われる）
    if ((window.__millrectLastEditAt || 0) > syncStartedAt) return;
    const prev = getState();
    const view = {
      currentPageId: prev.currentPageId,
      currentLayerId: prev.currentLayerId,
      zoom: prev.zoom,
      panX: prev.panX,
      panY: prev.panY,
    };
    importProjectFromJsonString(data);
    const s = getState();
    if (s.pages?.some((p) => p.id === view.currentPageId)) {
      s.currentPageId = view.currentPageId;
      const page = s.pages.find((p) => p.id === view.currentPageId);
      if (page?.layers?.some((l) => l.id === view.currentLayerId)) s.currentLayerId = view.currentLayerId;
    }
    Object.assign(s, { zoom: view.zoom, panX: view.panX, panY: view.panY });
    if (typeof render === "function") render();
    if (typeof updateAll === "function") updateAll();
    if (typeof markProjectSaved === "function") markProjectSaved();
    const tab = typeof getProjectTabs === "function" ? getProjectTabs().find((t) => t.projectId === id) : null;
    if (tab && s.projectName) tab.name = s.projectName;
    if (typeof renderProjectTabs === "function") renderProjectTabs();
  }

  // 送る前に画像を検査し、条件外（古いプロジェクトの SVG・巨大画像など）は作り直す。
  // 作り直したらブラウザ側の保存データも更新する（毎回作り直さないように）
  async function prepareForUpload(row) {
    let data = row.data;
    let project;
    try {
      project = JSON.parse(data);
    } catch (_) {
      return data;
    }
    let changed = false;
    const fix = async (holder) => {
      if (!holder?.dataUrl || isImageDataUrlSyncSafe(holder.dataUrl)) return;
      try {
        holder.dataUrl = (await sanitizeImageDataUrl(holder.dataUrl)).dataUrl;
      } catch (_) {
        holder.dataUrl = null; // 読めない画像は落とす（サーバーが受け付けないため）
      }
      changed = true;
    };
    const walk = async (shapes) => {
      for (const s of shapes || []) {
        if (s?.type === "image" || s?.dataUrl !== undefined) await fix(s);
        if (s?.children) await walk(s.children);
      }
    };
    for (const page of project.pages || []) {
      if (page.referenceImage) {
        await fix(page.referenceImage);
        if (!page.referenceImage.dataUrl) page.referenceImage = null;
      }
      for (const layer of page.layers || []) await walk(layer.shapes);
    }
    if (!changed) return data;
    data = JSON.stringify(project, null, 2);
    await dbSaveProject(row.id, row.name, data, row.thumbnail || "", row.updatedAt);
    return data;
  }

  function newConflictId() {
    return genId("proj");
  }

  // ── 同期本体 ──
  async function syncNow() {
    if (!st.user) return;
    if (st.syncing) {
      st.again = true;
      return;
    }
    st.syncing = true;
    st.again = false;
    emit();
    const startedAt = Date.now();
    let error = null;
    try {
      if (typeof flushAutosave === "function") await flushAutosave();
      const meta = loadMeta();
      // 同期中にメニュー操作などでメタ情報が変わることがあるので、ここでの変更は記録しておき、
      // 最後に最新のメタ情報へ重ねて保存する（読み込み時のコピーで上書きしない）
      const ops = [];
      const setP = (id, v) => {
        meta.projects[id] = v;
        ops.push(["set", id, v]);
      };
      const delP = (id) => {
        delete meta.projects[id];
        ops.push(["del", id]);
      };
      const delD = (id, rev) => {
        delete meta.deletes[id];
        ops.push(["delD", id, rev]);
      };
      const list = await A().listProjects();
      st.usage = list.usage;
      const remote = new Map(list.projects.map((p) => [p.id, p]));
      const locals = await dbListProjects();
      const local = new Map(locals.map((p) => [p.id, p]));
      const open = openProjectIds();
      let blocked = null; // 容量超過などでアップロードを止めた理由

      const upload = async (row, baseRev) => {
        if (blocked) return false;
        const full = await dbLoadProject(row.id);
        if (!full) return false;
        const data = await prepareForUpload(full);
        try {
          const r = await A().putProject(row.id, {
            name: full.name || "",
            data,
            thumbnail: full.thumbnail || "",
            updatedAt: full.updatedAt,
            baseRev,
          });
          setP(row.id, { rev: r.rev, localUpdatedAt: full.updatedAt });
          st.usage = r.usage;
          return true;
        } catch (e) {
          if (e.status === 409) {
            st.again = true; // 他の端末が先に保存した → もう一周で競合として処理
          } else if (e.status === 413 || e.reason === "invalid_image") {
            blocked = { reason: e.reason || "too_large", message: e.message, projectName: full.name };
          } else {
            throw e;
          }
          return false;
        }
      };

      const download = async (r) => {
        const { project } = await A().getProject(r.id);
        await dbSaveProject(r.id, project.name, project.data, project.thumbnail || "", project.updatedAt);
        setP(r.id, { rev: project.rev, localUpdatedAt: project.updatedAt });
        if (open.has(r.id)) reloadActive(r.id, project.data, startedAt);
      };

      // 1) クラウドから外した / 削除したもの
      for (const [id, rev] of Object.entries(meta.deletes)) {
        const r = remote.get(id);
        if (r && !r.deleted && r.rev === rev) {
          try {
            await A().deleteProject(id, rev);
          } catch (e) {
            if (e.status !== 409) throw e;
          }
          remote.delete(id);
        } else if (r && !r.deleted) {
          // 外した後に別の端末が更新していた → 削除はせず、相手の版を残す
        } else {
          remote.delete(id);
        }
        delD(id, rev);
      }

      // 2) この端末のクラウドプロジェクト
      for (const row of locals) {
        const m = meta.projects[row.id];
        const r = remote.get(row.id);
        // ブラウザのみのプロジェクト（クラウドに無い / クラウドから外した跡だけが残っている）
        if (!m && (!r || r.deleted)) continue;
        const localChanged = !m || row.updatedAt > m.localUpdatedAt;

        if (!r) {
          await upload(row, 0);
          continue;
        }
        if (r.deleted) {
          // 他の端末で削除された。手元で編集中・表示中なら作り直して残す
          if (localChanged || open.has(row.id)) {
            await upload(row, r.rev);
          } else {
            await dbDeleteProject(row.id, { fromSync: true });
            delP(row.id);
          }
          continue;
        }
        const remoteChanged = !m || r.rev !== m.rev;
        if (!localChanged && !remoteChanged) continue;
        if (localChanged && !remoteChanged) {
          await upload(row, r.rev);
          continue;
        }
        if (!localChanged && remoteChanged) {
          await download(r);
          continue;
        }

        // 両方変わっている
        const mine = await dbLoadProject(row.id);
        const { project: theirs } = await A().getProject(row.id);
        if (mine?.data === theirs.data) {
          setP(row.id, { rev: theirs.rev, localUpdatedAt: row.updatedAt });
          continue;
        }
        const copyName = (name) => t("sync.conflictCopy", { name: name || t("default.unnamed") });
        if (theirs.updatedAt >= row.updatedAt) {
          // 相手が新しい: 手元の版を競合コピーとして逃がしてから、相手の版を受け取る
          const copyId = newConflictId();
          await dbSaveProject(copyId, copyName(mine.name), mine.data, mine.thumbnail || "", mine.updatedAt);
          setP(copyId, { rev: 0, localUpdatedAt: 0 });
          await dbSaveProject(row.id, theirs.name, theirs.data, theirs.thumbnail || "", theirs.updatedAt);
          setP(row.id, { rev: theirs.rev, localUpdatedAt: theirs.updatedAt });
          if (open.has(row.id)) reloadActive(row.id, theirs.data, startedAt);
          await upload({ id: copyId }, 0);
        } else {
          // 手元が新しい: 相手の版を競合コピーとして受け取り、手元の版で上書きする
          const copyId = newConflictId();
          await dbSaveProject(copyId, copyName(theirs.name), theirs.data, theirs.thumbnail || "", theirs.updatedAt);
          setP(copyId, { rev: 0, localUpdatedAt: 0 });
          await upload(row, theirs.rev);
          await upload({ id: copyId }, 0);
        }
        error = error || { reason: "conflict", message: t("sync.conflictNotice") };
      }

      // 3) この端末に無いクラウドプロジェクト
      for (const r of remote.values()) {
        if (r.deleted || local.has(r.id)) continue;
        await download(r);
      }

      commitMeta(ops);
      if (blocked) error = blocked;
      st.lastSyncAt = Date.now();
    } catch (e) {
      if (e?.status === 401) {
        st.user = null; // セッション切れ
      }
      error = { reason: e?.reason || "error", message: e?.message || String(e) };
      console.warn("[sync]", e);
    } finally {
      st.syncing = false;
      st.error = error;
      emit();
      if (typeof renderProjectTabs === "function") renderProjectTabs();
      if (st.again) scheduleSync(1000);
    }
  }

  function scheduleSync(delay = SYNC_DEBOUNCE_MS) {
    if (!st.user) return;
    clearTimeout(st.timer);
    st.timer = setTimeout(() => syncNow(), delay);
  }

  // ── 保存先の切り替え ──
  function setProjectCloud(id, on) {
    if (!st.user || !id) return;
    const meta = loadMeta();
    if (on) {
      if (!meta.projects[id]) meta.projects[id] = { rev: 0, localUpdatedAt: 0 };
      delete meta.deletes[id];
    } else if (meta.projects[id]) {
      // サーバーから消す（ブラウザの保存データはそのまま残る）
      // rev 0（未アップロード）でも記録する: 同期中にアップロードされた場合に、その版を消せるように
      meta.deletes[id] = meta.projects[id].rev;
      delete meta.projects[id];
    }
    saveMeta(meta);
    emit();
    syncNow();
  }

  // ── アプリからのフック ──
  // 新しいプロジェクトを作ったとき（ui.js）
  // cloud: 新規作成フォームのチェック（省略時は「新しいプロジェクトをクラウドに保存」の設定）
  window.cloudSyncOnProjectCreated = (id, cloud) => {
    if (!st.user || !id) return;
    const meta = loadMeta();
    const on = typeof cloud === "boolean" ? cloud : meta.defaultCloud;
    if (!on || meta.projects[id]) return;
    meta.projects[id] = { rev: 0, localUpdatedAt: 0 };
    saveMeta(meta);
  };
  // 保存されたとき（autosave.js）
  window.cloudSyncOnLocalSave = (id) => {
    if (isCloudProject(id)) scheduleSync();
  };
  // ブラウザから削除したとき（db.js）。クラウドのプロジェクトなら他の端末からも消す
  window.cloudSyncNoteDeleted = (id) => {
    if (!st.user) return;
    const meta = loadMeta();
    const m = meta.projects[id];
    if (!m) return;
    meta.deletes[id] = m.rev;
    delete meta.projects[id];
    saveMeta(meta);
    scheduleSync(500);
  };
  window.isCloudProject = isCloudProject;
  window.setProjectCloud = setProjectCloud;
  // プロジェクト一覧・新規作成フォームでクラウド保存のチェックを出すか（ログイン中だけ）
  window.cloudSyncSignedIn = () => !!st.user;
  window.cloudSyncDefaultCloud = () => !!(st.user && loadMeta().defaultCloud);
  window.cloudSyncNow = syncNow;
  window.getCloudSyncStatus = getStatus;

  // ── UI ─────────────────────────────────────────────────────────────
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function fmtBytes(n) {
    if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.ceil(n / 1024)} KB`;
  }

  function statusText() {
    if (st.syncing) return t("sync.status.syncing");
    if (st.error) {
      if (st.error.reason === "storage_full") return t("sync.error.storageFull");
      if (st.error.reason === "project_limit") return t("sync.error.projectLimit");
      if (st.error.reason === "project_too_large") return t("sync.error.projectTooLarge", { name: st.error.projectName || "" });
      if (st.error.reason === "invalid_image") return t("sync.error.invalidImage", { name: st.error.projectName || "" });
      if (st.error.reason === "conflict") return st.error.message;
      if (st.error.reason === "offline") return t("sync.error.offline");
      return t("sync.error.generic");
    }
    if (st.lastSyncAt) {
      const d = new Date(st.lastSyncAt);
      return t("sync.status.synced", { time: `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}` });
    }
    return "";
  }

  function usageText() {
    const u = st.usage;
    if (!u?.limits) return "";
    if (u.limits.unlimited) return t("sync.usageUnlimited", { used: fmtBytes(u.bytes) });
    return t("sync.usage", { used: fmtBytes(u.bytes), limit: fmtBytes(u.limits.storageBytes) });
  }

  // メニュー（☰）の「アカウント」欄。未対応環境では空
  window.cloudSyncMenuSectionHtml = function () {
    if (!st.available) return "";
    if (!st.user) {
      return `
        <section class="project-menu-section project-menu-section-account" id="pma-account-section">
          <h3>${t("account.section")}</h3>
          <button type="button" class="project-menu-item" id="pma-account-login">
            <span class="project-menu-item-main"><i data-lucide="log-in"></i><span>${t("account.login")}</span></span>
          </button>
          <p class="project-menu-sponsor-note">${t("account.loginNote")}</p>
        </section>`;
    }
    const cur = typeof getCurrentProjectId === "function" ? getCurrentProjectId() : null;
    const cloud = isCloudProject(cur);
    const meta = loadMeta();
    return `
      <section class="project-menu-section project-menu-section-account" id="pma-account-section">
        <h3>${t("account.section")}</h3>
        <p class="account-menu-email"><i data-lucide="user-round"></i><span>${esc(st.user.email)}</span></p>
        ${
          cur
            ? `<div class="account-menu-row">
          <span>${t("sync.thisProject")}</span>
          <div class="account-seg" role="radiogroup" aria-label="${t("sync.thisProject")}">
            <button type="button" role="radio" data-cloud="0" aria-checked="${!cloud}"><i data-lucide="monitor"></i>${t("sync.browserOnly")}</button>
            <button type="button" role="radio" data-cloud="1" aria-checked="${cloud}"><i data-lucide="cloud"></i>${t("sync.cloud")}</button>
          </div>
        </div>`
            : ""
        }
        <label class="account-menu-check"><input type="checkbox" id="pma-default-cloud" ${meta.defaultCloud ? "checked" : ""}> ${t("sync.defaultCloud")}</label>
        <p class="account-menu-status" id="pma-sync-status" role="status">${esc(statusText())}${usageText() ? ` · ${esc(usageText())}` : ""}</p>
        <button type="button" class="project-menu-item" id="pma-sync-now">
          <span class="project-menu-item-main"><i data-lucide="refresh-cw"></i><span>${t("sync.now")}</span></span>
        </button>
        <a class="project-menu-item" href="/account/" target="_blank" rel="noopener">
          <span class="project-menu-item-main"><i data-lucide="user-cog"></i><span>${t("account.page")}</span></span>
          <i data-lucide="external-link" class="project-menu-item-ext"></i>
        </a>
        <button type="button" class="project-menu-item" id="pma-account-logout">
          <span class="project-menu-item-main"><i data-lucide="log-out"></i><span>${t("account.logout")}</span></span>
        </button>
      </section>`;
  };

  window.bindCloudSyncMenuSection = function (overlay, closeMenu) {
    const section = overlay.querySelector("#pma-account-section");
    if (!section) return;
    const refresh = () => {
      section.outerHTML = window.cloudSyncMenuSectionHtml();
      if (window.lucide) window.lucide.createIcons();
      window.bindCloudSyncMenuSection(overlay, closeMenu);
    };
    section.querySelector("#pma-account-login")?.addEventListener("click", () => {
      closeMenu();
      showLoginDialog();
    });
    section.querySelectorAll("[data-cloud]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const on = btn.dataset.cloud === "1";
        const id = getCurrentProjectId();
        if (on === isCloudProject(id)) return;
        if (!on && !confirm(t("sync.confirmBrowserOnly"))) return;
        setProjectCloud(id, on);
        refresh();
      }),
    );
    section.querySelector("#pma-default-cloud")?.addEventListener("change", (e) => {
      const meta = loadMeta();
      meta.defaultCloud = e.target.checked;
      saveMeta(meta);
    });
    section.querySelector("#pma-sync-now")?.addEventListener("click", () => syncNow());
    section.querySelector("#pma-account-logout")?.addEventListener("click", async () => {
      if (!confirm(t("account.confirmLogout"))) return;
      try {
        await A().logout();
      } catch (_) {
        /* オフラインでも手元はログアウト扱い */
      }
      st.user = null;
      emit();
      refresh();
    });
    const onSync = () => {
      const el = overlay.querySelector("#pma-sync-status");
      if (el) el.textContent = statusText() + (usageText() ? ` · ${usageText()}` : "");
    };
    window.addEventListener("millrect:sync", onSync);
    new MutationObserver((_, obs) => {
      if (!overlay.isConnected) {
        window.removeEventListener("millrect:sync", onSync);
        obs.disconnect();
      }
    }).observe(document.body, { childList: true });
  };

  // ── ログインダイアログ（メールの確認コード / パスキー） ──
  function showLoginDialog() {
    if (document.getElementById("account-overlay")) return;
    const overlay = document.createElement("div");
    overlay.id = "account-overlay";
    overlay.className = "feedback-overlay";
    overlay.innerHTML = `<div id="account-dialog" role="dialog" aria-modal="true" aria-labelledby="account-title">
      <div class="pl-header"><h2 id="account-title">${t("account.loginTitle")}</h2><button type="button" class="pl-btn-close" aria-label="${t("startup.cancel")}">✕</button></div>
      <p class="pl-subtitle">${t("account.loginLead")}</p>
      <form id="account-email-form" class="account-form">
        <label for="account-email">${t("account.email")}</label>
        <input id="account-email" type="email" autocomplete="username webauthn" required inputmode="email" placeholder="you@example.com">
        <button type="submit" class="startup-primary">${t("account.sendCode")}</button>
      </form>
      <form id="account-code-form" class="account-form" hidden>
        <label for="account-code">${t("account.code")}</label>
        <input id="account-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required placeholder="123456">
        <button type="submit" class="startup-primary">${t("account.verify")}</button>
        <button type="button" class="account-link" id="account-back">${t("account.changeAddress")}</button>
      </form>
      <div class="account-divider" id="account-passkey-wrap" ${A().passkeySupported() ? "" : "hidden"}><span>${t("account.or")}</span></div>
      <button type="button" class="pl-btn-secondary account-passkey" id="account-passkey" ${A().passkeySupported() ? "" : "hidden"}><i data-lucide="key-round"></i>${t("account.passkeyLogin")}</button>
      <p id="account-status" class="feedback-status" role="status"></p>
    </div>`;
    document.body.appendChild(overlay);
    if (window.lucide) window.lucide.createIcons();
    const $ = (s) => overlay.querySelector(s);
    const close = () => overlay.remove();
    $(".pl-btn-close").addEventListener("click", close);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    overlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
    });
    const status = (msg) => ($("#account-status").textContent = msg || "");
    let email = "";

    $("#account-email-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      email = $("#account-email").value.trim();
      const btn = e.submitter || $("#account-email-form button");
      btn.disabled = true;
      status(t("account.sending"));
      try {
        await A().startEmail(email);
        $("#account-email-form").hidden = true;
        $("#account-code-form").hidden = false;
        status(t("account.codeSent", { email }));
        $("#account-code").focus();
      } catch (err) {
        status(err.status === 429 ? t("account.error.tooMany") : t("account.error.send"));
      } finally {
        btn.disabled = false;
      }
    });
    $("#account-back").addEventListener("click", () => {
      $("#account-code-form").hidden = true;
      $("#account-email-form").hidden = false;
      status("");
    });
    $("#account-code-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("#account-code-form .startup-primary");
      btn.disabled = true;
      try {
        const r = await A().verifyEmail(email, $("#account-code").value);
        close();
        await onSignedIn(r, { offerPasskey: !r.passkeys?.length });
      } catch (err) {
        status(
          err.reason === "expired"
            ? t("account.error.expired")
            : err.reason === "locked"
              ? t("account.error.locked")
              : t("account.error.code"),
        );
      } finally {
        btn.disabled = false;
      }
    });
    $("#account-passkey").addEventListener("click", async () => {
      status("");
      try {
        const r = await A().passkeyLogin();
        close();
        await onSignedIn(r, { offerPasskey: false });
      } catch (err) {
        if (err?.name === "NotAllowedError" || err?.name === "AbortError") return;
        status(err?.message && err.status ? err.message : t("account.error.passkey"));
      }
    });
    $("#account-email").focus();
  }
  window.showLoginDialog = showLoginDialog;

  async function onSignedIn(r, { offerPasskey }) {
    st.user = r.user;
    st.passkeys = r.passkeys || [];
    st.usage = r.usage || null;
    emit();
    const meta = loadMeta();
    if (!meta.asked) {
      meta.asked = true;
      saveMeta(meta);
      const locals = await dbListProjects();
      const candidates = locals.filter((p) => !meta.projects[p.id]);
      if (candidates.length && confirm(t("sync.askUploadExisting", { count: candidates.length }))) {
        for (const p of candidates) meta.projects[p.id] = { rev: 0, localUpdatedAt: 0 };
        saveMeta(meta);
      }
    }
    syncNow();
    if (offerPasskey && A().passkeySupported() && confirm(t("account.offerPasskey"))) {
      try {
        await A().passkeyRegister();
        alert(t("account.passkeyAdded"));
      } catch (err) {
        if (err?.name !== "NotAllowedError" && err?.name !== "AbortError") alert(t("account.error.passkey"));
      }
    }
  }

  // ── 起動 ──
  async function init() {
    if (!/^https?:$/.test(location.protocol) || !window.MillrectAccount) return;
    let r;
    try {
      r = await A().me();
    } catch (_) {
      return;
    }
    if (r === undefined) return; // 会員 API の無いサーバー
    st.available = true;
    if (r) {
      st.user = r.user;
      st.passkeys = r.passkeys || [];
      st.usage = r.usage || null;
    }
    emit();
    if (st.user) syncNow();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") scheduleSync(300);
      else if (typeof flushAutosave === "function") flushAutosave().then(() => st.user && syncNow());
    });
    window.addEventListener("online", () => scheduleSync(300));
    window.addEventListener("focus", () => scheduleSync(1000));
    setInterval(() => {
      if (document.visibilityState === "visible") syncNow();
    }, SYNC_INTERVAL_MS);
    // 会員ページなど別タブでログイン状態が変わったら追従する
    window.addEventListener("millrect:account", (e) => {
      st.user = e.detail?.user || null;
      emit();
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
