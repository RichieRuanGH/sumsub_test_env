-- Sumsub 多租户 API 凭证表：支持同一部署下配置多组 (clientId, env) → appToken/secretKey，
-- 替代此前只能靠 .env 里两个静态 sandbox/production 凭证的模式。secret_key/webhook_secret
-- 用 AES-256-GCM 加密落库（见 src/services/credential-crypto.js），列名以 _enc 结尾。
-- 独立 SQL 文件，随 docker-compose.yml 新增的 volume 挂载条目一并加载到
-- /docker-entrypoint-initdb.d/。用 CREATE TABLE IF NOT EXISTS，可安全对已初始化过的数据库重复执行。
--
-- Sumsub multi-tenant API credential table: supports configuring multiple (clientId, env) ->
-- appToken/secretKey pairs within one deployment, replacing the previous model where only two
-- static sandbox/production credentials could be set via .env. secret_key/webhook_secret are
-- stored AES-256-GCM encrypted (see src/services/credential-crypto.js), column names end in _enc.
-- A standalone SQL file, loaded into /docker-entrypoint-initdb.d/ via the extra volume mount added
-- to docker-compose.yml. Uses CREATE TABLE IF NOT EXISTS, safe to re-run against an
-- already-initialized database.
CREATE TABLE IF NOT EXISTS sumsub_credentials (
  id                  SERIAL PRIMARY KEY,
  client_id           VARCHAR(64) NOT NULL,       -- 本地租户标签，非 Sumsub 官方概念 / local tenant label, not a Sumsub-native concept
  env                 VARCHAR(20) NOT NULL,       -- 'sandbox' | 'production'
  label               VARCHAR(255),
  api_url             VARCHAR(255) NOT NULL DEFAULT 'https://api.sumsub.com',
  app_token           VARCHAR(255) NOT NULL,
  secret_key_enc      TEXT NOT NULL,
  webhook_secret_enc  TEXT,
  is_default          BOOLEAN NOT NULL DEFAULT false,  -- 系统默认兜底凭证，任意时刻至多一条 / the system's fallback-of-last-resort credential, at most one row at a time
  is_active           BOOLEAN NOT NULL DEFAULT true,
  created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (client_id, env)
);

-- 用部分唯一索引保证 is_default=true 的行至多一条（Postgres 没有 CHECK 子查询，只能用这种方式）
-- Uses a partial unique index to guarantee at most one is_default=true row (Postgres has no
-- subquery CHECK constraints, this is the standard way to enforce it)
CREATE UNIQUE INDEX IF NOT EXISTS uq_sumsub_credentials_default
  ON sumsub_credentials (is_default) WHERE is_default = true;

CREATE INDEX IF NOT EXISTS idx_sumsub_credentials_client ON sumsub_credentials(client_id);
CREATE INDEX IF NOT EXISTS idx_sumsub_credentials_active  ON sumsub_credentials(is_active);

-- Fireblocks Workspace ↔ Sumsub 凭证绑定：Workspace 本身没有 DB 表（定义于
-- config/fireblocks-workspaces.json，见 fireblocks-workspace-service.js），这里不设外键，
-- workspace_id 就是该 JSON 配置里的 key，与 fireblocks_vault_addresses.workspace_id 同样的约定。
-- 自动化出/入金判断时按 Fireblocks webhook 传入的 workspaceId 查这张表决定用哪组 Sumsub 凭证。
--
-- Fireblocks Workspace <-> Sumsub credential binding: Workspaces have no DB table of their own
-- (defined in config/fireblocks-workspaces.json, see fireblocks-workspace-service.js), so no
-- foreign key here — workspace_id is just the key from that JSON config, the same convention as
-- fireblocks_vault_addresses.workspace_id. Automated outbound/inbound determination looks up this
-- table by the workspaceId carried in the Fireblocks webhook to decide which Sumsub credential to use.
CREATE TABLE IF NOT EXISTS fireblocks_workspace_sumsub_bindings (
  workspace_id   VARCHAR(128) PRIMARY KEY,
  credential_id  INTEGER NOT NULL REFERENCES sumsub_credentials(id),
  updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
