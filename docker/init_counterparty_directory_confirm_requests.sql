-- 对手方确认请求：新条目缺 client_notify_email 时，给关联的本公司客户发确认提醒邮件，邮件里带一个
-- 仅限该条记录的 token 链接（免登录页面）。库里只存 token 的 SHA-256，不存明文；每个条目最多一个
-- 请求（UNIQUE entry_id 同时承担"只发一次"的去重）；条目删除时请求级联删除。
--
-- Counterparty confirm requests: when a new entry lacks client_notify_email, a confirmation reminder
-- email goes to the linked company client, carrying a token link (login-free page) scoped to that
-- single record. Only the token's SHA-256 is stored, never the plaintext; each entry has at most one
-- request (UNIQUE entry_id also provides the "send only once" dedup); requests cascade-delete with
-- the entry.
CREATE TABLE IF NOT EXISTS counterparty_confirm_requests (
  id            SERIAL PRIMARY KEY,
  entry_id      INTEGER NOT NULL UNIQUE REFERENCES travel_rule_counterparty_directory(id) ON DELETE CASCADE,
  token_hash    CHAR(64) NOT NULL UNIQUE,
  expires_at    TIMESTAMPTZ NOT NULL,
  sent_to       TEXT,
  email_error   TEXT,
  submitted_at  TIMESTAMPTZ,
  submitted_ip  VARCHAR(64),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
