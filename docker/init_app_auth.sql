-- 登录认证 + 手动操作审计日志所需的三张表。系统级表，不属于任何具体业务（Travel Rule/
-- Fireblocks），沿用 app_mail_settings 的 app_ 前缀命名惯例。
-- The three tables backing the login gate + manual-operation audit log. System-level tables, not
-- tied to any specific business domain (Travel Rule/Fireblocks) — named with the app_ prefix,
-- consistent with app_mail_settings.

-- 账号表：不做自助注册，账号由管理员用 scripts/create-admin-user.js 一次性创建。
-- password_hash 存 bcryptjs 哈希后的值，明文密码从不落库。
-- User accounts: no self-registration — accounts are created one at a time by an admin via
-- scripts/create-admin-user.js. password_hash stores the bcryptjs hash; the plaintext password is
-- never persisted.
CREATE TABLE IF NOT EXISTS app_users (
  id            SERIAL PRIMARY KEY,
  username      VARCHAR(64) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  display_name  VARCHAR(128),
  status        VARCHAR(20) NOT NULL DEFAULT 'active',  -- 'active' | 'disabled'
  created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  last_login_at TIMESTAMP
);

-- connect-pg-simple 官方推荐的 session 表结构（见其 README 的 table.sql）——手动建表而不是让它
-- 运行时 createTableIfMissing，与本项目"schema 变更都走 docker/init_*.sql 迁移文件"的既有约定
-- 保持一致。
-- The session table schema recommended by connect-pg-simple's own README (table.sql) — created
-- explicitly here instead of relying on its runtime createTableIfMissing option, consistent with
-- this project's existing convention that all schema changes go through docker/init_*.sql migration
-- files.
CREATE TABLE IF NOT EXISTS session (
  sid    VARCHAR NOT NULL COLLATE "default" PRIMARY KEY,
  sess   JSON NOT NULL,
  expire TIMESTAMP(6) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_expire ON session(expire);

-- 手动操作审计日志：所有 /api/* 的 POST/PUT/PATCH/DELETE 请求（不含两个 webhook 端点——它们已有
-- 自己的事件日志表 fireblocks_webhook_events/travel_rule_status_events）。request_body 落库前会先
-- 经过 audit-log-service.js 的 redact() 脱敏（密码/私钥/API密钥等已知敏感字段替换成 "***"）。
-- Manual-operation audit log: every POST/PUT/PATCH/DELETE request under /api/* (excluding the two
-- webhook endpoints, which already have their own event-log tables —
-- fireblocks_webhook_events/travel_rule_status_events). request_body is redacted by
-- audit-log-service.js's redact() before being persisted (known-sensitive fields like
-- passwords/private keys/API secrets are replaced with "***").
CREATE TABLE IF NOT EXISTS app_audit_log (
  id           BIGSERIAL PRIMARY KEY,
  user_id      INTEGER,
  username     VARCHAR(64),
  method       VARCHAR(10) NOT NULL,
  path         VARCHAR(255) NOT NULL,
  status_code  INTEGER,
  duration_ms  INTEGER,
  request_body JSONB,
  ip           VARCHAR(64),
  created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_app_audit_log_user_id ON app_audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_app_audit_log_created_at ON app_audit_log(created_at DESC);
