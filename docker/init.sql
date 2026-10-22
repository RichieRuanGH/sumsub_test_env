-- 用户表
-- Users table
CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  user_id VARCHAR(255) UNIQUE NOT NULL,
  email VARCHAR(255),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 审核结果表
-- Verification results table
CREATE TABLE verification_results (
  id SERIAL PRIMARY KEY,
  user_id VARCHAR(255) NOT NULL REFERENCES users(user_id),
  status VARCHAR(50),
  review_result TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_user_id ON users(user_id);
CREATE INDEX idx_verification_user_id ON verification_results(user_id);

-- Travel Rule Applicant 登记表
-- Travel Rule applicant registration table
-- 仅在收到 Sumsub Webhook 确认「创建完成」且「审核通过（GREEN）」后才写入
-- Only written once the Sumsub webhook confirms "creation complete" and "review approved (GREEN)"
-- （由 src/services/applicant-persistence-service.js 维护）
-- (maintained by src/services/applicant-persistence-service.js)
CREATE TABLE IF NOT EXISTS travel_rule_applicants (
  id                  SERIAL PRIMARY KEY,
  sumsub_applicant_id VARCHAR(64) UNIQUE NOT NULL,
  external_user_id    VARCHAR(255) NOT NULL,
  applicant_type      VARCHAR(20) NOT NULL,      -- 'individual' | 'company'
  level_name          VARCHAR(255),
  env                 VARCHAR(20) NOT NULL,      -- 'sandbox' | 'production'
  info                JSONB,                     -- firstName/lastName/companyName/country 等 / firstName/lastName/companyName/country etc.
  review_status       VARCHAR(20) NOT NULL DEFAULT 'approved',
  approved_at         TIMESTAMP NOT NULL,
  created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_applicants_type_env ON travel_rule_applicants(applicant_type, env);

-- 出金受益人档案表：记录"发送方 applicant → 受益人钱包"这一对关系已收集到的身份信息，
-- Outbound beneficiary profile table: records the identity info already collected for the "sender applicant → beneficiary wallet" pairing,
-- 是出金 Travel Rule 全自动提交（跳过 SDK）的核心依据
-- it is the core basis for fully automatic outbound Travel Rule submission (skipping the SDK)
-- （由 src/services/counterparty-profile-service.js 维护，
-- (maintained by src/services/counterparty-profile-service.js,
--   写入时机由 src/services/counterparty-profile-capture-service.js 在
--   writes are triggered by src/services/counterparty-profile-capture-service.js
--   Sumsub applicantKytTxnApproved Webhook 后自动捕获）
--   automatically captured after the Sumsub applicantKytTxnApproved webhook)
CREATE TABLE IF NOT EXISTS travel_rule_counterparty_profiles (
  id                             SERIAL PRIMARY KEY,
  applicant_id                   VARCHAR(64) NOT NULL,      -- 发送方（我方客户）Sumsub applicantId / sender's (our client's) Sumsub applicantId
  sender_wallet_address          VARCHAR(255) NOT NULL,
  counterparty_wallet_address    VARCHAR(255) NOT NULL,
  counterparty_type              VARCHAR(20) NOT NULL,      -- 'individual' | 'company'
  counterparty_info              JSONB,                     -- firstName/lastName 或 companyName / firstName/lastName or companyName
  counterparty_vasp_internal_id  VARCHAR(64),                -- 对方 VASP internalId（从已完成的 KYT 记录捕获）/ counterparty VASP internalId (captured from completed KYT record)
  currency_code                  VARCHAR(20),
  crypto_chain                   VARCHAR(20),
  env                            VARCHAR(20) NOT NULL,
  created_at                     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (applicant_id, counterparty_wallet_address, env)
);

-- Sumsub VASP 目录本地缓存（对应"添加白名单钱包"方案的第三步，独立工具，
-- Local cache of the Sumsub VASP directory (corresponds to step 3 of the "add whitelisted wallet" flow, a standalone tool,
-- 不是全自动提交的硬依赖——internalId 直接从已完成的 KYT 记录里捕获）
-- not a hard dependency of fully automatic submission — internalId is captured directly from the completed KYT record)
-- 由 src/services/vasp-directory-service.js 维护
-- maintained by src/services/vasp-directory-service.js
CREATE TABLE IF NOT EXISTS travel_rule_vasp_cache (
  internal_id  VARCHAR(64) PRIMARY KEY,
  name         VARCHAR(255),
  raw          JSONB,
  synced_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 出金 Travel Rule 直接提交（跳过 SDK，手动测试面板）历史记录表：
-- Outbound Travel Rule direct-submission (skipping the SDK, manual test panel) history table:
-- 每次调用 POST /resources/kyt/txns（个人/公司四种发送方-受益人组合场景）都会写入一条记录，
-- every call to POST /resources/kyt/txns (four individual/company sender-beneficiary combination scenarios) writes one row here,
-- 无论成功或失败；request_body 保存完整请求体快照，供前端"历史记录"下拉框一键回填表单。
-- whether it succeeds or fails; request_body stores a full snapshot of the request body, letting the frontend's
-- "history" dropdown auto-fill the form with one click.
-- （由 src/services/direct-submission-service.js 维护）
-- (maintained by src/services/direct-submission-service.js)
CREATE TABLE IF NOT EXISTS travel_rule_direct_submissions (
  id                             SERIAL PRIMARY KEY,
  txn_id                         VARCHAR(255),
  scenario                       VARCHAR(30) NOT NULL,  -- 'individual_individual' | 'individual_company' | 'company_individual' | 'company_company'
  direction                      VARCHAR(10) NOT NULL DEFAULT 'out',
  applicant_type                 VARCHAR(20) NOT NULL,
  applicant_external_user_id     VARCHAR(255),
  applicant_info                 JSONB,
  counterparty_type              VARCHAR(20) NOT NULL,
  counterparty_info              JSONB,
  counterparty_vasp_internal_id  VARCHAR(64),
  amount                         NUMERIC,
  currency_code                  VARCHAR(20),
  crypto_chain                   VARCHAR(20),
  contract_address               VARCHAR(255),
  memo                           VARCHAR(255),
  env                            VARCHAR(20) NOT NULL,
  request_body                   JSONB NOT NULL,
  response_body                  JSONB,
  success                        BOOLEAN NOT NULL,
  created_at                     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_direct_submissions_env      ON travel_rule_direct_submissions(env);
CREATE INDEX IF NOT EXISTS idx_tr_direct_submissions_scenario ON travel_rule_direct_submissions(scenario);
CREATE INDEX IF NOT EXISTS idx_tr_direct_submissions_created  ON travel_rule_direct_submissions(created_at DESC);

-- Fireblocks 交易记录表：每一笔经过 handleTransactionCreated 处理的 Fireblocks 交易
-- （真实 Webhook 或模拟测试均会写入）一行记录，覆盖出金/入金、Travel Rule 状态、冻结/解冻状态。
-- Fireblocks transaction record table: one row for every Fireblocks transaction processed by
-- handleTransactionCreated (both real webhooks and mock test triggers write here), covering
-- outbound/inbound direction, Travel Rule status, and freeze/unfreeze state.
--
-- 在此之前，这些信息只存在于进程内存（freeze-store.js 的 Map + fb-event-log.js 的环形缓冲区），
-- 服务重启即丢失；本表提供跨重启的持久化查询能力。写入/更新均为 best-effort（数据库不可用时
-- 静默跳过，不影响 Fireblocks/Sumsub 主流程，与 applicant-persistence-service.js 相同约定）。
-- Previously this information only existed in process memory (the Map in freeze-store.js and the
-- ring buffer in fb-event-log.js) and was lost on every restart; this table provides queryable
-- persistence across restarts. Writes/updates are best-effort (silently skipped when the database
-- is unavailable, never affecting the Fireblocks/Sumsub main flow — same convention as
-- applicant-persistence-service.js).
-- （由 src/services/fb-transaction-persistence-service.js 维护）
-- (maintained by src/services/fb-transaction-persistence-service.js)
CREATE TABLE IF NOT EXISTS travel_rule_fireblocks_transactions (
  id              SERIAL PRIMARY KEY,
  txn_id          VARCHAR(255) UNIQUE NOT NULL,   -- Fireblocks 交易 ID（resourceId / data.id）/ Fireblocks transaction ID (resourceId / data.id)
  workspace_id    VARCHAR(128),                   -- 来自 webhook payload 顶层 workspaceId，可为空（旧数据/单 workspace 部署）/ from the webhook payload's top-level workspaceId; may be null (legacy data / single-workspace deployments)
  direction       VARCHAR(10) NOT NULL,           -- 'in' | 'out'
  action          VARCHAR(30),                    -- 'inbound_tr' | 'direct_submit' | 'websdk_created' | 'skipped'
  amount          NUMERIC,
  currency_code   VARCHAR(20),
  crypto_chain    VARCHAR(20),
  from_wallet     VARCHAR(255),
  to_wallet       VARCHAR(255),
  user_id         VARCHAR(255),
  user_email      VARCHAR(255),
  applicant_id    VARCHAR(64),                    -- Sumsub applicantId
  tr_txn_id       VARCHAR(64),                    -- Sumsub KYT/Travel Rule 记录 ID / Sumsub KYT/Travel Rule record ID
  tr_status       VARCHAR(30),                    -- 'created' | 'sdk_created' | 'existing' | 'error' | 'skipped_no_wallets' 等 / etc.
  frozen          BOOLEAN NOT NULL DEFAULT false,
  frozen_at       TIMESTAMP,
  unfrozen_at     TIMESTAMP,
  tr_rejected_at  TIMESTAMP,                      -- TR 被拒绝但交易仍保持冻结，等待人工处理 / TR was rejected but the transaction stays frozen, awaiting manual handling
  email_sent      BOOLEAN NOT NULL DEFAULT false,
  email_to        VARCHAR(255),
  env             VARCHAR(20),                    -- 'sandbox' | 'production'
  source          VARCHAR(10),                    -- 'real' | 'mock'
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_fb_txns_direction   ON travel_rule_fireblocks_transactions(direction);
CREATE INDEX IF NOT EXISTS idx_fb_txns_workspace    ON travel_rule_fireblocks_transactions(workspace_id);
CREATE INDEX IF NOT EXISTS idx_fb_txns_frozen       ON travel_rule_fireblocks_transactions(frozen);
CREATE INDEX IF NOT EXISTS idx_fb_txns_created      ON travel_rule_fireblocks_transactions(created_at DESC);

-- 入金 Travel Rule 检查确认重设计（对手方 VASP 主动发起的 Incoming Transfer Request）新增两张表。
-- Inbound Travel Rule check/confirmation redesign (counterparty-VASP-initiated Incoming Transfer
-- Request) adds the following two tables.

-- OnHold 是独立状态，不与 rejected 混淆；命中预检不匹配/被拒但资金仍到账时置位 compliance_flag。
-- OnHold is a distinct status, not conflated with rejected; compliance_flag is set when funds
-- still arrive despite a mismatched/rejected precheck.
ALTER TABLE travel_rule_fireblocks_transactions ADD COLUMN IF NOT EXISTS on_hold_at TIMESTAMP;
ALTER TABLE travel_rule_fireblocks_transactions ADD COLUMN IF NOT EXISTS compliance_flag BOOLEAN NOT NULL DEFAULT false;

-- 本方 Vault 地址缓存：钱包归属权判断的依据（Fireblocks 无地址反查接口，需自行维护）。
-- 由 src/services/fireblocks-vault-address-service.js 维护，通过手动"同步"按钮触发枚举写入。
-- Our own Vault address cache: the basis for wallet-ownership determination (Fireblocks has no
-- reverse address lookup, so this must be maintained ourselves). Maintained by
-- src/services/fireblocks-vault-address-service.js, populated via a manual "sync" trigger.
CREATE TABLE IF NOT EXISTS fireblocks_vault_addresses (
  id                SERIAL PRIMARY KEY,
  address           VARCHAR(255) NOT NULL,
  asset_id          VARCHAR(64),
  -- 该 asset_id 底层运行的网络/链（Fireblocks GET /v1/supported_assets 返回的 nativeAsset 字段，
  -- 见 fireblocks-client.js 的 getSupportedAssets()）——不从 asset_id 字符串猜测拆分，只信任这个
  -- 权威接口的数据；接口调用失败或该资产查不到时留空，不阻断地址本身的同步。
  -- The network/chain this asset_id actually runs on (the nativeAsset field returned by Fireblocks
  -- GET /v1/supported_assets, see getSupportedAssets() in fireblocks-client.js) — never guessed by
  -- parsing the asset_id string, only this authoritative endpoint's data is trusted; left null if
  -- the call fails or the asset isn't found, without blocking the address sync itself.
  network           VARCHAR(64),
  vault_account_id  VARCHAR(64),
  vault_account_name VARCHAR(255),
  workspace_id      VARCHAR(128),
  -- 这条缓存地址当前绑定给了哪个本公司客户（travel_rule_company_clients.external_user_id）——
  -- 不设外键约束，纯字符串关联，与项目里其它 external_user_id 字段的处理方式一致；
  -- 由 company-client-service.js 的 bindVaultAddressesFromCache() 在通过"从缓存选择绑定"
  -- 方式绑定 Payment 时写入，可反复覆盖（只表示"当前归属"，不是历史记录）。
  -- Which company client (travel_rule_company_clients.external_user_id) this cached address is
  -- currently bound to — no FK constraint, a plain string association, consistent with how other
  -- external_user_id fields are handled elsewhere in this project; written by
  -- bindVaultAddressesFromCache() in company-client-service.js when bound via the "bind from
  -- cache" flow, and can be overwritten repeatedly (reflects "current owner" only, not history).
  bound_external_user_id VARCHAR(255),
  synced_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_fb_vault_addr_address   ON fireblocks_vault_addresses(address);
CREATE INDEX IF NOT EXISTS idx_fb_vault_addr_workspace ON fireblocks_vault_addresses(workspace_id);
CREATE INDEX IF NOT EXISTS idx_fb_vault_addr_bound_user ON fireblocks_vault_addresses(bound_external_user_id);
-- 用表达式唯一索引代替普通 UNIQUE(address, asset_id, workspace_id)：workspace_id 为 NULL
-- （默认单 Workspace 部署、未显式传 workspaceId 时）的场景下，Postgres 认为两个 NULL
-- 不相等，普通 UNIQUE 约束形同虚设——ON CONFLICT 永远不会命中，每次同步都会插入新的
-- 重复行。COALESCE(workspace_id, '') 把 NULL 归一化为空字符串参与去重比较，修复该问题。
-- Uses an expression-based unique index instead of a plain UNIQUE(address, asset_id,
-- workspace_id): when workspace_id is NULL (the default single-workspace deployment, when no
-- workspaceId is explicitly passed), Postgres treats two NULLs as unequal, so the plain UNIQUE
-- constraint is effectively inert — ON CONFLICT never matches, and every sync inserts fresh
-- duplicate rows. COALESCE(workspace_id, '') normalizes NULL to an empty string for the
-- dedup comparison, fixing this.
CREATE UNIQUE INDEX IF NOT EXISTS uq_fb_vault_identity
  ON fireblocks_vault_addresses (address, asset_id, COALESCE(workspace_id, ''));

-- 对手方 VASP 主动发起的入金 Travel Rule 预检请求全生命周期记录。以 Sumsub 的 kyt_txn_id 为主键
-- （不是 Fireblocks txnId）——因为预检发生在链上转账之前，此时往往还没有对应的 Fireblocks 交易。
-- 由 src/services/incoming-request-persistence-service.js 维护，业务编排见
-- src/services/incoming-transfer-service.js。
-- Full-lifecycle record of a counterparty-VASP-initiated inbound Travel Rule precheck request.
-- Keyed by Sumsub's kyt_txn_id (not the Fireblocks txnId) — since the precheck happens before the
-- on-chain transfer, there's often no corresponding Fireblocks transaction yet. Maintained by
-- src/services/incoming-request-persistence-service.js; orchestration in
-- src/services/incoming-transfer-service.js.
CREATE TABLE IF NOT EXISTS travel_rule_incoming_requests (
  id                  SERIAL PRIMARY KEY,
  kyt_txn_id          VARCHAR(64) UNIQUE NOT NULL,
  workspace_id        VARCHAR(128),                 -- 由命中的 Vault 地址缓存反查得出 / resolved from the matched Vault address cache entry
  need_masking        BOOLEAN,
  destination_wallet  VARCHAR(255),                 -- 我方钱包（入金时即收款地址）/ our wallet (the receiving address, this table being inbound-only)
  origin_wallet       VARCHAR(255),                 -- 对方钱包 / counterparty's wallet
  direction           VARCHAR(10),                  -- Sumsub data.info.direction，预检记录应恒为 'in' / should always be 'in'
  record_type         VARCHAR(20),                  -- Sumsub data.type，应为 'travelRule' / should be 'travelRule'
  ownership_status    VARCHAR(20) NOT NULL DEFAULT 'pending_manual', -- 'pending_manual' | 'confirmed' | 'unconfirmed'
  tr_status           VARCHAR(20) NOT NULL DEFAULT 'created',        -- 'created' | 'on_hold' | 'approved' | 'rejected'
  applicant_id        VARCHAR(64),
  counterparty_info   JSONB,
  on_hold_at          TIMESTAMP,
  approved_at         TIMESTAMP,
  rejected_at         TIMESTAMP,
  matched_fb_txn_id   VARCHAR(255),                 -- 命中真实 Fireblocks 入金后回填 / filled in once matched to a real Fireblocks inbound transaction
  env                 VARCHAR(20),
  created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_incoming_req_wallets ON travel_rule_incoming_requests(destination_wallet, origin_wallet);
CREATE INDEX IF NOT EXISTS idx_tr_incoming_req_status  ON travel_rule_incoming_requests(ownership_status, tr_status);
CREATE INDEX IF NOT EXISTS idx_tr_incoming_req_matched ON travel_rule_incoming_requests(matched_fb_txn_id);
CREATE INDEX IF NOT EXISTS idx_tr_incoming_req_direction ON travel_rule_incoming_requests(direction);
