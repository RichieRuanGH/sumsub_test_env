-- Fireblocks 白名单地址缓存表：External Wallet / Internal Wallet 的
-- (workspace, wallet_type, wallet_id, asset_id) → address 映射本地缓存。
--
-- 背景：同一笔 Fireblocks 转账若目标不是"我方 Vault 账户"而是一个已加入白名单的
-- External Wallet（第三方地址簿条目）或 Internal Wallet（常见于跨 Workspace/跨组织但同属
-- Fireblocks 的转账，把对方 Workspace 的 Vault 登记为"内部钱包"），webhook payload 里的
-- source/destination 只会带 { type, id, name, subType }，没有原始链上地址。本表与既有的
-- fireblocks_vault_addresses（只覆盖我方 Vault 账户）互补，共同支撑
-- fireblocks-transaction-service.js 的 resolveAddress() 在 Fireblocks 实时 API 查询失败/
-- 未配置凭证时的"中间表"兜底解析。独立 SQL 文件，随 docker-compose.yml 新增的 volume 挂载
-- 条目一并加载到 /docker-entrypoint-initdb.d/。用 CREATE TABLE IF NOT EXISTS，可安全对已
-- 初始化过的数据库重复执行。
--
-- Fireblocks whitelist-address cache table: a local (workspace, wallet_type, wallet_id, asset_id)
-- → address mapping for External Wallets / Internal Wallets.
--
-- Background: when a Fireblocks transfer's destination isn't "our own Vault account" but rather a
-- whitelisted External Wallet (a third-party address-book entry) or Internal Wallet (commonly used
-- for cross-workspace/cross-organization-but-still-Fireblocks transfers, where the other
-- workspace's Vault is registered as an "internal wallet"), the webhook payload's source/
-- destination only carries { type, id, name, subType } — no raw on-chain address. This table
-- complements the existing fireblocks_vault_addresses (which only covers our own Vault accounts),
-- together backing resolveAddress()'s "intermediate table" fallback in
-- fireblocks-transaction-service.js for when the live Fireblocks API call fails or credentials
-- aren't configured. A standalone SQL file, loaded into /docker-entrypoint-initdb.d/ via the extra
-- volume mount added to docker-compose.yml. Uses CREATE TABLE IF NOT EXISTS, safe to re-run
-- against an already-initialized database.

CREATE TABLE IF NOT EXISTS fireblocks_whitelisted_addresses (
  id            SERIAL PRIMARY KEY,
  workspace_id  VARCHAR(128),            -- 缺省代表默认单 Workspace 凭证 / omitted means the default single-workspace credentials
  wallet_type   VARCHAR(20) NOT NULL,    -- 'EXTERNAL_WALLET' | 'INTERNAL_WALLET'
  wallet_id     VARCHAR(128) NOT NULL,   -- Fireblocks 白名单条目内部 ID（对应 webhook data.source.id / data.destination.id）/ Fireblocks whitelist entry's internal ID (matches webhook data.source.id / data.destination.id)
  wallet_name   VARCHAR(255),
  asset_id      VARCHAR(64) NOT NULL,
  address       VARCHAR(255) NOT NULL,
  tag           VARCHAR(255),            -- destination tag/memo（XRP/EOS/Stellar 等 memo 类网络）/ destination tag/memo (for memo-based networks like XRP/EOS/Stellar)
  synced_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 用表达式唯一索引代替普通 UNIQUE(workspace_id, ...)：原因同 init.sql 里
-- fireblocks_vault_addresses 的 uq_fb_vault_identity 索引——workspace_id 为 NULL（默认单
-- Workspace 部署）时，普通 UNIQUE 约束因 NULL≠NULL 而形同虚设，ON CONFLICT 永远不命中，
-- 每次同步都会插入重复行。COALESCE(workspace_id, '') 修复该问题。
-- Uses an expression-based unique index instead of a plain UNIQUE(workspace_id, ...) — same
-- reason as fireblocks_vault_addresses's uq_fb_vault_identity index in init.sql: when
-- workspace_id is NULL (the default single-workspace deployment), a plain UNIQUE constraint is
-- effectively inert because NULL≠NULL, so ON CONFLICT never matches and every sync inserts
-- duplicate rows. COALESCE(workspace_id, '') fixes this.
CREATE UNIQUE INDEX IF NOT EXISTS uq_fb_whitelist_identity
  ON fireblocks_whitelisted_addresses (COALESCE(workspace_id, ''), wallet_type, wallet_id, asset_id);

CREATE INDEX IF NOT EXISTS idx_fb_whitelist_address ON fireblocks_whitelisted_addresses(workspace_id, address);
CREATE INDEX IF NOT EXISTS idx_fb_whitelist_entity  ON fireblocks_whitelisted_addresses(workspace_id, wallet_type, wallet_id);
