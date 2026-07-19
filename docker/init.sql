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
