-- Fireblocks ↔ Integral 客户余额上下分（充值审核 / 提现）
-- Fireblocks <-> Integral client balance top-up/withdraw (deposit review / withdraw)
--
-- 独立于 docker/init.sql 的单独文件，随 docker-compose.yml 里新增的 volume 挂载条目一并加载到
-- /docker-entrypoint-initdb.d/。所有表均用 CREATE TABLE IF NOT EXISTS，可安全对已初始化过的数据库重复执行。
-- A standalone file kept separate from docker/init.sql, loaded into /docker-entrypoint-initdb.d/ via
-- the extra volume mount added to docker-compose.yml. All tables use CREATE TABLE IF NOT EXISTS, safe
-- to re-run against an already-initialized database.

-- Integral 客户映射表（占位）：手动登记 Fireblocks Vault/地址 或 出金备注匹配规则 → Integral 客户。
-- 匹配逻辑目前是占位实现（见 src/services/integral-customer-service.js），待确定 Integral 侧真实
-- 客户标识体系后再更新这张表的结构和匹配逻辑，不影响本次上下分功能骨架的其余部分。
-- Integral customer mapping table (placeholder): manually registers a Fireblocks vault/address, or an
-- outbound-memo matching rule, to an Integral customer. The matching logic is a placeholder for now
-- (see src/services/integral-customer-service.js) — this table's shape and matching logic will be
-- updated once the real Integral customer identity scheme is confirmed; that won't affect the rest of
-- this feature's skeleton.
CREATE TABLE IF NOT EXISTS travel_rule_integral_customers (
  id                       SERIAL PRIMARY KEY,
  label                    VARCHAR(255) NOT NULL,
  integral_customer_id     VARCHAR(128) NOT NULL,       -- 占位：Integral 侧客户标识，格式待确认 / placeholder: Integral-side customer id, format TBD
  fireblocks_workspace_id  VARCHAR(128),                 -- 入金匹配用 / used for inbound matching
  fireblocks_vault_account_id VARCHAR(64),
  fireblocks_address       VARCHAR(255),
  memo_pattern             VARCHAR(255),                 -- 出金匹配用（占位：子串匹配）/ used for outbound matching (placeholder: substring match)
  currency_code            VARCHAR(20),
  created_at               TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at               TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_integral_customers_vault ON travel_rule_integral_customers(fireblocks_workspace_id, fireblocks_vault_account_id);
CREATE INDEX IF NOT EXISTS idx_tr_integral_customers_addr  ON travel_rule_integral_customers(fireblocks_address);

-- 入金：Fireblocks Vault 收到交易完成 webhook 后落一条不可篡改的审核记录，人工在前端 Approve/Reject。
-- 与既有的 Travel Rule 合规冻结/放行流程（travel_rule_fireblocks_transactions）完全独立并行——
-- 本表只管 Integral 余额是否上账，不影响 TR 合规判定。
-- Inbound: when Fireblocks pushes a transaction-completed webhook for a vault, an immutable review
-- record is written here; staff approve/reject from the frontend. Fully independent of, and runs in
-- parallel with, the existing Travel Rule compliance freeze/release flow
-- (travel_rule_fireblocks_transactions) — this table only concerns whether the Integral balance gets
-- credited, not the TR compliance determination.
CREATE TABLE IF NOT EXISTS travel_rule_deposit_records (
  id                    SERIAL PRIMARY KEY,
  fb_txn_id             VARCHAR(255) UNIQUE NOT NULL,
  workspace_id          VARCHAR(128),
  vault_account_id      VARCHAR(64),
  asset_address         VARCHAR(255),
  amount                NUMERIC NOT NULL,
  currency_code         VARCHAR(20),
  crypto_chain          VARCHAR(64),
  memo                  VARCHAR(500),
  customer_ref_id       VARCHAR(255),                 -- webhook 原始 customerRefId，未解析出映射客户时留作线索 / raw webhook customerRefId, kept as a clue when no mapped customer is resolved
  integral_customer_id  INTEGER REFERENCES travel_rule_integral_customers(id),
  status                VARCHAR(20) NOT NULL DEFAULT 'pending_review',  -- 'pending_review' | 'approved' | 'rejected'
  decided_by            VARCHAR(255),
  decided_at            TIMESTAMP,
  reject_reason         TEXT,
  integral_credit_result JSONB,
  created_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_deposit_records_status ON travel_rule_deposit_records(status);
CREATE INDEX IF NOT EXISTS idx_tr_deposit_records_customer ON travel_rule_deposit_records(integral_customer_id);

-- 出金：Integral 客户余额本地持仓冻结台账（Integral 公开文档未见 freeze/hold 端点，采用内部台账方案——
-- 可用余额 = Integral 查询到的余额 − 该客户所有 status='open' 的冻结记录之和）。
-- Outbound: local ledger of Integral customer balance holds (Integral's public docs show no
-- freeze/hold endpoint, so we use an internal-ledger approach — available balance = balance queried
-- from Integral minus the sum of that customer's open holds).
CREATE TABLE IF NOT EXISTS travel_rule_integral_balance_holds (
  id                    SERIAL PRIMARY KEY,
  integral_customer_id  INTEGER NOT NULL REFERENCES travel_rule_integral_customers(id),
  amount                NUMERIC NOT NULL,
  currency_code         VARCHAR(20),
  status                VARCHAR(20) NOT NULL DEFAULT 'open',   -- 'open' | 'released'
  withdraw_request_id   INTEGER,
  created_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  released_at           TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_integral_holds_customer ON travel_rule_integral_balance_holds(integral_customer_id, status);

-- 出金请求台账：vault/asset/amount/memo 表单提交 → 解析 Integral 客户 → 待确认 → 确认后建冻结台账 +
-- 发起 Fireblocks 交易 → 链上完成 webhook 回调后解除冻结 + 标记完成。
-- Withdraw request ledger: vault/asset/amount/memo form submission -> resolve Integral customer ->
-- pending confirm -> on confirm, create a hold + broadcast a Fireblocks transaction -> on the
-- on-chain-completed webhook callback, release the hold + mark completed.
CREATE TABLE IF NOT EXISTS travel_rule_withdraw_requests (
  id                    SERIAL PRIMARY KEY,
  workspace_id          VARCHAR(128),
  vault_account_id      VARCHAR(64) NOT NULL,
  asset_id              VARCHAR(64) NOT NULL,
  destination_address   VARCHAR(255) NOT NULL,
  amount                NUMERIC NOT NULL,
  memo                  VARCHAR(500),
  integral_customer_id  INTEGER REFERENCES travel_rule_integral_customers(id),
  hold_id               INTEGER REFERENCES travel_rule_integral_balance_holds(id),
  status                VARCHAR(20) NOT NULL DEFAULT 'pending_confirm',
    -- 'pending_confirm' | 'holding' | 'submitted' | 'completed' | 'failed' | 'cancelled'
  fb_txn_id             VARCHAR(255),
  requested_by          VARCHAR(255),
  error_message         TEXT,
  created_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  completed_at          TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_withdraw_requests_status ON travel_rule_withdraw_requests(status);
CREATE INDEX IF NOT EXISTS idx_tr_withdraw_requests_fb_txn ON travel_rule_withdraw_requests(fb_txn_id);
