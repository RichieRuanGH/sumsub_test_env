-- 交易对手地址簿：手动维护的对手方身份 + 钱包地址 + 所属 Workspace + 关联本公司客户，
-- 供出/入金各手动表单（出金 Step1、Direct-submit、入金检查）下拉选择、自动填充，避免每次
-- 重复手动录入。与 travel_rule_counterparty_profiles（分支1全自动的合规判断依据，由系统
-- 自动捕获写入）是两张不同用途的表：本表面向人工维护、服务表单填写体验。
--
-- 独立于 docker/init.sql 的单独文件，随 docker-compose.yml 新增的第三条 volume 挂载条目
-- 一并加载到 /docker-entrypoint-initdb.d/（需在 init_company_outbound.sql 之后，因为
-- company_client_id 是外键）。
--
-- Counterparty address book: manually maintained counterparty identity + wallet address +
-- owning Workspace + linked company client, for the outbound/inbound manual forms (Outbound Step
-- 1, Direct-submit, Inbound check) to select from a dropdown and auto-fill, avoiding repeated
-- manual entry. Distinct in purpose from travel_rule_counterparty_profiles (the compliance basis
-- for Branch 1's full automation, auto-captured by the system) — this table is for manual
-- maintenance, serving form-filling UX.
--
-- A standalone file kept separate from docker/init.sql, loaded into /docker-entrypoint-initdb.d/
-- via the third volume mount entry added to docker-compose.yml (must come after
-- init_company_outbound.sql, since company_client_id is a foreign key into it).
CREATE TABLE IF NOT EXISTS travel_rule_counterparty_directory (
  id                       SERIAL PRIMARY KEY,
  label                    VARCHAR(255),                -- 下拉框展示用别名，留空则回退用身份信息拼出的姓名 / dropdown display alias; falls back to the name assembled from counterparty_info when blank
  counterparty_type        VARCHAR(20) NOT NULL DEFAULT 'individual',  -- 'individual' | 'company'
  counterparty_info        JSONB NOT NULL DEFAULT '{}', -- firstName/lastName/firstNameEn/lastNameEn 或 fullName/fullNameEn / or fullName/fullNameEn
  ceo_info                  JSONB,                       -- 选填，仅 company 类型有意义：{firstName,firstNameEn,lastName,lastNameEn,nameType}，nameType 固定 "birthName" / optional, only meaningful for the company type: {firstName,firstNameEn,lastName,lastNameEn,nameType}, nameType fixed to "birthName"
  wallet_address            VARCHAR(255) NOT NULL,
  currency_code             VARCHAR(200),  -- Fireblocks assetId 有时是较长的可读名称（如 "Ethereum Testnet Sepolia"），20 太短会写入报错 / Fireblocks assetId is sometimes a longer human-readable name (e.g. "Ethereum Testnet Sepolia"); 20 is too short and errors on write
  crypto_chain              VARCHAR(200),
  vasp_internal_id          VARCHAR(64),                 -- 对方 VASP internalId（选填）/ counterparty VASP internalId (optional)
  fireblocks_workspace_id   VARCHAR(128),                -- 这个对手方通常出现在哪个 Fireblocks Workspace 下的交易中 / which Fireblocks Workspace this counterparty typically appears in
  company_client_id         INTEGER REFERENCES travel_rule_company_clients(id),  -- 关联本公司客户（可选）/ linked company client (optional)
  env                       VARCHAR(20) NOT NULL DEFAULT 'sandbox',
  notes                     TEXT,
  created_at                TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at                TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (wallet_address, env)
);

CREATE INDEX IF NOT EXISTS idx_tr_cp_directory_workspace ON travel_rule_counterparty_directory(fireblocks_workspace_id);
CREATE INDEX IF NOT EXISTS idx_tr_cp_directory_client    ON travel_rule_counterparty_directory(company_client_id);
CREATE INDEX IF NOT EXISTS idx_tr_cp_directory_wallet    ON travel_rule_counterparty_directory(wallet_address);
