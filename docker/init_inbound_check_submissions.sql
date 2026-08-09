-- 手动入金检查（After Deposit，无 beneficiaryTxnId 时使用）Step B 手动创建记录表。
-- 此前这条提交路径（POST /api/tr/txns/inbound → trService.createInboundTravelRule()）是纯粹的
-- Sumsub API 透传，成功/失败都不落任何库——运营在"入金检查"卡片手动创建的记录完全没有可查询、
-- 可监控的痕迹。本表补上这个缺口，写法与 travel_rule_direct_submissions（"直接提交"卡片，
-- 手动出金的落库表）保持一致：不管成功失败都尝试写一条，fail-open，不影响提交本身的返回值/异常。
-- 独立 SQL 文件，随 docker-compose.yml 新增的 volume 挂载条目一并加载到
-- /docker-entrypoint-initdb.d/，不与主 init.sql 混合。用 CREATE TABLE IF NOT EXISTS，
-- 可安全对已初始化过的数据库重复执行。
--
-- Manual inbound check (After Deposit, used when there's no beneficiaryTxnId) Step B manual-create
-- submission record table. This submission path (POST /api/tr/txns/inbound ->
-- trService.createInboundTravelRule()) was previously a bare Sumsub API passthrough — success or
-- failure, nothing was ever persisted, leaving no queryable/monitorable trace of records an operator
-- manually created via the "inbound check" card. This table fills that gap, following the same
-- convention as travel_rule_direct_submissions (the "direct submit" card, manual outbound's
-- persistence table): a row is attempted regardless of success/failure, fail-open, never affecting
-- the submission's own return value/exceptions. A standalone SQL file, loaded into
-- /docker-entrypoint-initdb.d/ via the extra volume mount added to docker-compose.yml, not mixed
-- into the main init.sql. Uses CREATE TABLE IF NOT EXISTS, safe to re-run against an
-- already-initialized database.

CREATE TABLE IF NOT EXISTS travel_rule_inbound_check_submissions (
  id                             SERIAL PRIMARY KEY,
  txn_id                         VARCHAR(255) NOT NULL,   -- 我方内部 txnId（manual_in_<timestamp>），提交时随 data.txnId 一并发给 Sumsub
  applicant_id                   VARCHAR(64),              -- Sumsub applicantId（受益方，即我方客户，由 getOrCreateApplicant 解析）
  beneficiary_external_user_id   VARCHAR(255) NOT NULL,    -- userId（受益方 externalUserId）
  beneficiary_name               VARCHAR(255),             -- userName（选填）
  to_wallet                      VARCHAR(255) NOT NULL,    -- 我方（受益方）收款钱包
  from_wallet                    VARCHAR(255) NOT NULL,    -- 发送方钱包
  amount                         NUMERIC,
  currency_code                  VARCHAR(200),  -- Fireblocks assetId 有时是较长的可读名称（如 "Ethereum Testnet Sepolia"），20 太短会写入报错，与 init_counterparty_directory.sql 同一教训 / Fireblocks assetId is sometimes a longer human-readable name (e.g. "Ethereum Testnet Sepolia"); 20 is too short and errors on write — same lesson as init_counterparty_directory.sql
  crypto_chain                   VARCHAR(200),
  payment_txn_id                 VARCHAR(255) NOT NULL,    -- 链上交易哈希（Sumsub After Deposit 场景官方要求必填）
  env                             VARCHAR(20),              -- 'sandbox' | 'production'
  request_body                   JSONB,                    -- 提交给 Sumsub 的完整请求体
  response_body                  JSONB,                    -- Sumsub 响应（成功为完整交易记录，失败为错误详情）
  success                         BOOLEAN NOT NULL,
  created_at                      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_inbound_check_txn_id      ON travel_rule_inbound_check_submissions(txn_id);
CREATE INDEX IF NOT EXISTS idx_tr_inbound_check_beneficiary ON travel_rule_inbound_check_submissions(beneficiary_external_user_id);
CREATE INDEX IF NOT EXISTS idx_tr_inbound_check_payment_txn ON travel_rule_inbound_check_submissions(payment_txn_id);
CREATE INDEX IF NOT EXISTS idx_tr_inbound_check_created     ON travel_rule_inbound_check_submissions(created_at DESC);
