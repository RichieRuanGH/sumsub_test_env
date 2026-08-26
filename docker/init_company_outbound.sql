-- 出金 Travel Rule 自动化 · 场景1：本公司客户 → 外公司客户
-- Outbound Travel Rule automation · Scenario 1: our company client → external company client
--
-- 独立于 docker/init.sql 的单独文件（按用户要求不与主 init 脚本混合），随 docker-compose.yml
-- 里新增的 volume 挂载条目一并加载到 /docker-entrypoint-initdb.d/。三张表均用
-- CREATE TABLE IF NOT EXISTS，可安全地对已初始化过的数据库重复执行。
-- A standalone file kept separate from docker/init.sql (per requirement, not mixed with the main
-- init script), loaded into /docker-entrypoint-initdb.d/ via the extra volume mount added to
-- docker-compose.yml. All three tables use CREATE TABLE IF NOT EXISTS, safe to re-run against an
-- already-initialized database.

-- 本公司客户登记表：手动录入的 KYB 身份信息 + 对应的 Fireblocks Workspace，
-- 创建 Sumsub applicant 成功后回填 sumsub_applicant_id。
-- 由 src/services/company-client-persistence-service.js 维护，业务编排见
-- src/services/company-client-service.js。
-- Our company client registry: manually entered KYB identity info + the corresponding Fireblocks
-- Workspace. sumsub_applicant_id is filled in once the Sumsub applicant is successfully created.
-- Maintained by src/services/company-client-persistence-service.js; orchestration in
-- src/services/company-client-service.js.
CREATE TABLE IF NOT EXISTS travel_rule_company_clients (
  id                       SERIAL PRIMARY KEY,
  external_user_id         VARCHAR(255) UNIQUE NOT NULL,
  fireblocks_workspace_id  VARCHAR(128) NOT NULL,
  sumsub_applicant_id      VARCHAR(64) UNIQUE,          -- 创建成功后回填 / filled in after successful creation
  company_info             JSONB NOT NULL,              -- companyName/registrationNumber/country（Sumsub KYB fixedInfo.companyInfo 字段）/ etc.
  level_name               VARCHAR(255),
  notify_email             VARCHAR(255),                -- 逐客户配置的合规提醒邮箱 / per-client compliance notification email
  kyb_status                VARCHAR(20) NOT NULL DEFAULT 'pending',  -- 'pending' | 'approved' | 'rejected'（由 applicantReviewed webhook 回填）/ (filled in by the applicantReviewed webhook)
  status                    VARCHAR(20) NOT NULL DEFAULT 'draft',    -- 'draft' | 'applicant_created' | 'active' | 'disabled'
  env                       VARCHAR(20) NOT NULL DEFAULT 'sandbox',
  created_at                TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at                TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_company_clients_workspace ON travel_rule_company_clients(fireblocks_workspace_id);
CREATE INDEX IF NOT EXISTS idx_tr_company_clients_status    ON travel_rule_company_clients(status, kyb_status);

-- 客户 ↔ Sumsub Payment Method 绑定：一个客户可绑定多个支付方式（v2.5 起支持 Sumsub
-- Add Payment Method 全部 5 种类型：cryptoWallet/bankCard/bankAccount/eWallet/other，
-- 字段依 https://docs.sumsub.com/reference/add-payment-method 的各类型必填字段设计）。
-- address 列承担所有类型通用的 accountIdentifier 角色（钱包地址/卡号/IBAN/账号等）；
-- fireblocks_vault_account_id 仅 cryptoWallet 类型使用，是出金 webhook 到达时按
-- workspace+vault 反查客户的主匹配键（Fireblocks webhook 的 data.source.id 可直接比对），
-- address 作为该场景的备用匹配键。由「手动添加 payment」操作写入，同时会调用 Sumsub
-- POST /resources/applicants/{id}/payments 把该支付方式关联到客户的 applicant
-- （见 src/services/wallet-address-service.js）。
-- Company client ↔ Sumsub Payment Method binding (as of v2.5, supports all 5 Sumsub Add Payment
-- Method types: cryptoWallet/bankCard/bankAccount/eWallet/other; fields designed per each type's
-- required fields at https://docs.sumsub.com/reference/add-payment-method). The address column
-- serves as the universal accountIdentifier role across all types (wallet address/card
-- number/IBAN/account number, etc.); fireblocks_vault_account_id is used only for the
-- cryptoWallet type — it's the primary match key when an outbound webhook arrives and needs to
-- look up the client by workspace+vault (directly comparable against the Fireblocks webhook's
-- data.source.id), with address as that scenario's fallback match key. Written by the "manually
-- add payment" action, which also calls Sumsub POST /resources/applicants/{id}/payments to link
-- the payment method to the client's applicant (see src/services/wallet-address-service.js).
CREATE TABLE IF NOT EXISTS travel_rule_company_client_vaults (
  id                            SERIAL PRIMARY KEY,
  company_client_id             INTEGER NOT NULL REFERENCES travel_rule_company_clients(id),
  payment_type                  VARCHAR(200) NOT NULL DEFAULT 'cryptoWallet',  -- 'cryptoWallet' | 'bankCard' | 'bankAccount' | 'eWallet' | 'other'
  fireblocks_vault_account_id   VARCHAR(64),   -- 仅 cryptoWallet 使用 / cryptoWallet only
  address                       VARCHAR(255),  -- 通用 accountIdentifier / universal accountIdentifier
  asset_id                      VARCHAR(64),   -- 已弃用，由 currency_code/crypto_chain 取代，保留列供旧数据兼容 / deprecated, superseded by currency_code/crypto_chain, kept for legacy data compatibility
  currency_code                 VARCHAR(200),  -- cryptoWallet 必填 / required for cryptoWallet
  crypto_chain                  VARCHAR(200),  -- cryptoWallet 必填 / required for cryptoWallet
  full_name                     VARCHAR(255),  -- bankCard/bankAccount 必填 / required for bankCard/bankAccount
  valid_until                   VARCHAR(200),  -- bankCard 必填（如 "2030-12-01"）/ required for bankCard (e.g. "2030-12-01")
  sub_type                      VARCHAR(64),   -- eWallet 必填（如 "PayPal"）/ required for eWallet (e.g. "PayPal")
  created_at                    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  -- 下面这条唯一约束按 asset 维度做了加固，见 docker/init_company_client_vaults_asset_dedup.sql
  -- This unique constraint was later hardened to also dedup by asset — see
  -- docker/init_company_client_vaults_asset_dedup.sql
  UNIQUE (company_client_id, fireblocks_vault_account_id, address)
);

CREATE INDEX IF NOT EXISTS idx_tr_company_vaults_vault_account ON travel_rule_company_client_vaults(fireblocks_vault_account_id);
CREATE INDEX IF NOT EXISTS idx_tr_company_vaults_address       ON travel_rule_company_client_vaults(address);

-- 自动化流程监控日志：新监控页面的数据源。scenario 字段为后续三个自动化场景预留
-- （本次只写入 'company_out_company'），使同一张表 + 同一套前端面板未来可直接复用。
-- 由 src/services/company-outbound-service.js 维护。
-- Automation monitoring log: the data source for the new monitoring page. The scenario column is
-- reserved for the three remaining automation scenarios (only 'company_out_company' is written by
-- this change), so the same table + frontend panel can be reused directly later.
-- Maintained by src/services/company-outbound-service.js.
CREATE TABLE IF NOT EXISTS travel_rule_automation_events (
  id                    SERIAL PRIMARY KEY,
  scenario              VARCHAR(30) NOT NULL DEFAULT 'company_out_company',
  fb_txn_id             VARCHAR(255),
  company_client_id     INTEGER REFERENCES travel_rule_company_clients(id),
  sumsub_applicant_id   VARCHAR(64),
  from_wallet           VARCHAR(255),
  to_wallet             VARCHAR(255),
  amount                NUMERIC,
  currency_code         VARCHAR(20),
  match_status          VARCHAR(30),               -- 'matched_auto_submitted' | 'matched_directory_fallback' | 'matched_websdk_fallback' | 'matched_no_applicant' | 'no_client_match' | 'error'（'matched_kyb_pending' 为历史值，KYB 不再阻塞自动化后不再产生，仅存量数据可能出现 / legacy value, no longer produced now that KYB no longer gates automation — may still appear in existing rows）
  tr_txn_id             VARCHAR(64),               -- Sumsub KYT 记录 ID，与 applicantKytTxnApproved/Rejected webhook 关联 / Sumsub KYT record ID, correlated with the applicantKytTxnApproved/Rejected webhook
  tr_outcome            VARCHAR(20) DEFAULT 'pending',  -- 'pending' | 'approved' | 'rejected' | 'on_hold'
  email_sent            BOOLEAN DEFAULT false,
  email_to              VARCHAR(255),
  error_message         TEXT,
  created_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_automation_events_client   ON travel_rule_automation_events(company_client_id);
CREATE INDEX IF NOT EXISTS idx_tr_automation_events_tr_txn   ON travel_rule_automation_events(tr_txn_id);
CREATE INDEX IF NOT EXISTS idx_tr_automation_events_scenario ON travel_rule_automation_events(scenario, match_status);
