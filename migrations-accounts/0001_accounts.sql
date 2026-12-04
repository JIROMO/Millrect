-- 会員（任意ログイン）と端末間同期。匿名の利用統計（millrect-usage）とは別 DB。
-- プロジェクト本体（JSON）は R2 に置き、ここには一覧・リビジョンだけを持つ。

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  -- 容量などの上限を決めるプラン（worker/src/account/plans.ts）。将来の有料プラン用
  plan TEXT NOT NULL DEFAULT 'free',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- メールで送る 6 桁コード。平文は保存せず SHA-256(コード + id) のみ
CREATE TABLE email_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('login', 'change_email')),
  user_id TEXT,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  ip_address TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX idx_email_codes_email ON email_codes (email, created_at);
CREATE INDEX idx_email_codes_ip ON email_codes (ip_address, created_at);

-- ログインセッション。Cookie の値は保存せず SHA-256 だけを持つ
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  user_agent TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions (user_id);

CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,               -- credential id (base64url)
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,          -- COSE 公開鍵 (base64url)
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,                   -- JSON 配列
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX idx_passkeys_user ON passkeys (user_id);

-- WebAuthn の challenge（数分で失効・1 回きり）
CREATE TABLE webauthn_challenges (
  id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'login')),
  user_id TEXT,
  expires_at TEXT NOT NULL
);

-- 同期対象プロジェクトの一覧。本体は R2: u/{user_id}/p/{id}.json
CREATE TABLE projects (
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  rev INTEGER NOT NULL,              -- サーバー側の版番号（保存ごとに +1）
  updated_at INTEGER NOT NULL,       -- クライアントでの最終編集時刻 (ms)
  size INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  server_updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);
