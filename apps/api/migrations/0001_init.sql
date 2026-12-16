-- 0001_init.sql: MultiSourceLedger 初始 Schema（兼容 Cloudflare D1 与本地 SQLite）

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('cash', 'wechat', 'alipay', 'debit_card', 'credit_card', 'other')),
  institution TEXT DEFAULT '',
  last4 TEXT DEFAULT '',
  is_archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  tx_type TEXT NOT NULL CHECK (tx_type IN ('expense', 'income')),
  icon TEXT DEFAULT '',
  color TEXT DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS classification_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  merchant_pattern TEXT NOT NULL,
  match_mode TEXT NOT NULL CHECK (match_mode IN ('contains', 'regex', 'exact')),
  target_tx_type TEXT CHECK (target_tx_type IN ('expense', 'income', 'transfer', 'refund')),
  target_category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS import_batches (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,
  filename TEXT DEFAULT '',
  total_count INTEGER NOT NULL DEFAULT 0,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  merged_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  source_hash TEXT NOT NULL UNIQUE,
  source_type TEXT NOT NULL,
  source_ref TEXT,
  occurred_at TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency TEXT NOT NULL DEFAULT 'CNY',
  direction TEXT NOT NULL CHECK (direction IN ('out', 'in')),
  tx_type TEXT NOT NULL CHECK (tx_type IN ('expense', 'income', 'transfer', 'refund')),
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'pending_review', 'archived')),
  account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  merchant TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  raw_payload TEXT,
  import_batch_id TEXT REFERENCES import_batches(id) ON DELETE SET NULL,
  account_hint TEXT,
  category_hint TEXT,
  merged_sources_json TEXT NOT NULL DEFAULT '[]',
  enriched_from_merchant TEXT,
  possible_duplicate_ids_json TEXT NOT NULL DEFAULT '[]',
  review_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tx_occurred_at ON transactions(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_tx_status_occurred ON transactions(status, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_tx_dedup_window ON transactions(direction, amount_cents, occurred_at);
CREATE INDEX IF NOT EXISTS idx_tx_category ON transactions(category_id, occurred_at DESC);

-- 第一层 O(1) 幂等索引：同时覆盖主来源与所有已合并来源的 sourceHash
CREATE TABLE IF NOT EXISTS transaction_source_hashes (
  source_hash TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tx_source_hashes_tx ON transaction_source_hashes(transaction_id);

-- 单用户 HttpOnly Cookie 的服务端 Session（仅存 token 杂凑）
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- 可轮换 Webhook Bearer Token（仅存 SHA-256 杂凑与前缀）
CREATE TABLE IF NOT EXISTS webhook_tokens (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL DEFAULT 'default',
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  is_revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT
);
