"use strict";

// 任意ログイン（会員）の API クライアント。アプリ本体（cloud-sync.js）と会員ページ（/account/）で共用。
// サーバー側は worker/src/account/*.ts。セッションは HttpOnly Cookie なので JS からトークンは触らない。

(function (g) {
  class AccountApiError extends Error {
    constructor(message, status, data) {
      super(message);
      this.status = status;
      this.reason = data?.reason || null;
      this.data = data || {};
    }
  }

  function locale() {
    try {
      if (typeof g.getLocale === "function") return g.getLocale();
    } catch (_) {
      /* noop */
    }
    return (document.documentElement.lang || navigator.language || "ja").startsWith("en") ? "en" : "ja";
  }

  async function api(path, { method = "GET", body } = {}) {
    let res;
    try {
      res = await fetch(`/api${path}`, {
        method,
        credentials: "same-origin",
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new AccountApiError("offline", 0, { reason: "offline" });
    }
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }
    if (!res.ok || !data?.ok) {
      throw new AccountApiError(data?.error || `HTTP ${res.status}`, res.status, data);
    }
    return data;
  }

  // ── WebAuthn の JSON ⇄ バイナリ変換（parse*FromJSON が無いブラウザ向け） ──
  const b64uToBuf = (s) => {
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  };
  const bufToB64u = (buf) => {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };

  function creationOptions(json) {
    if (PublicKeyCredential.parseCreationOptionsFromJSON) {
      return PublicKeyCredential.parseCreationOptionsFromJSON(json);
    }
    return {
      ...json,
      challenge: b64uToBuf(json.challenge),
      user: { ...json.user, id: b64uToBuf(json.user.id) },
      excludeCredentials: (json.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })),
    };
  }

  function requestOptions(json) {
    if (PublicKeyCredential.parseRequestOptionsFromJSON) {
      return PublicKeyCredential.parseRequestOptionsFromJSON(json);
    }
    return {
      ...json,
      challenge: b64uToBuf(json.challenge),
      allowCredentials: (json.allowCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })),
    };
  }

  function credentialToJSON(cred) {
    try {
      if (typeof cred.toJSON === "function") return cred.toJSON();
    } catch (_) {
      /* 一部ブラウザは toJSON が例外を投げる */
    }
    const r = cred.response;
    const response = { clientDataJSON: bufToB64u(r.clientDataJSON) };
    if (r.attestationObject) {
      response.attestationObject = bufToB64u(r.attestationObject);
      response.transports = r.getTransports ? r.getTransports() : [];
    }
    if (r.authenticatorData) {
      response.authenticatorData = bufToB64u(r.authenticatorData);
      response.signature = bufToB64u(r.signature);
      if (r.userHandle) response.userHandle = bufToB64u(r.userHandle);
    }
    return {
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      type: cred.type,
      response,
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
    };
  }

  const passkeySupported = () => typeof g.PublicKeyCredential === "function" && !!navigator.credentials;

  function emit(user) {
    g.dispatchEvent(new CustomEvent("millrect:account", { detail: { user } }));
  }

  const MillrectAccount = {
    AccountApiError,
    passkeySupported,

    // 未ログインなら null。サーバーに会員 API が無い環境（静的配信・Electron）は undefined
    async me() {
      try {
        const r = await api("/auth/me");
        return r.user ? r : null;
      } catch (e) {
        if (e.status === 401) return null;
        if (e.status === 404 || e.status === 405 || e.reason === "offline") return undefined;
        throw e;
      }
    },
    startEmail(email) {
      return api("/auth/email/start", { method: "POST", body: { email, locale: locale() } });
    },
    async verifyEmail(email, code) {
      const r = await api("/auth/email/verify", { method: "POST", body: { email, code } });
      emit(r.user);
      return r;
    },
    async passkeyLogin() {
      const { challengeId, options } = await api("/auth/passkey/login/options", { method: "POST", body: {} });
      const cred = await navigator.credentials.get({ publicKey: requestOptions(options) });
      const r = await api("/auth/passkey/login/verify", {
        method: "POST",
        body: { challengeId, response: credentialToJSON(cred) },
      });
      emit(r.user);
      return r;
    },
    async passkeyRegister(name) {
      const { challengeId, options } = await api("/account/passkeys/options", { method: "POST", body: {} });
      const cred = await navigator.credentials.create({ publicKey: creationOptions(options) });
      return api("/account/passkeys/verify", {
        method: "POST",
        body: { challengeId, response: credentialToJSON(cred), name },
      });
    },
    deletePasskey(id) {
      return api(`/account/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    async logout() {
      await api("/auth/logout", { method: "POST", body: {} });
      emit(null);
    },
    changeEmailStart(email) {
      return api("/account/email/start", { method: "POST", body: { email, locale: locale() } });
    },
    changeEmailVerify(email, code) {
      return api("/account/email/verify", { method: "POST", body: { email, code, locale: locale() } });
    },
    async deleteAccount(email) {
      const r = await api("/account/delete", { method: "POST", body: { email } });
      emit(null);
      return r;
    },
    // 同期
    listProjects() {
      return api("/sync/projects");
    },
    getProject(id) {
      return api(`/sync/projects/${encodeURIComponent(id)}`);
    },
    putProject(id, body) {
      return api(`/sync/projects/${encodeURIComponent(id)}`, { method: "PUT", body });
    },
    deleteProject(id, baseRev) {
      return api(`/sync/projects/${encodeURIComponent(id)}?baseRev=${baseRev}`, { method: "DELETE" });
    },
  };

  g.MillrectAccount = MillrectAccount;
})(typeof window !== "undefined" ? window : globalThis);
