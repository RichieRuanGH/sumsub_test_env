-- 出金受益人档案「待捕获」映射表（travel_rule_counterparty_capture_pending）。
-- 原本是 counterparty-profile-capture-store.js 里的纯内存 Map（key=fbTxnId），2026-08-13
-- 改为落库持久化——已知问题：内存实现下，如果 Sumsub 的 applicantKytTxnCreated /
-- applicantKytTxnApproved webhook 恰好在服务重启窗口期内到达，登记记录会丢失，受益人档案
-- （travel_rule_counterparty_directory 里 source='sumsub_verified' 的那类记录）永远不会被
-- 自动捕获，且不报错、不重试——这跟 travel_rule_hash_sync_pending 在 2026-08-08 修复过的
-- 是完全同一类问题，这次照搬同一套方案。
-- 独立 SQL 文件，随 docker-compose.yml 新增的 volume 挂载条目一并加载到
-- /docker-entrypoint-initdb.d/，不与主 init.sql 混合。用 CREATE TABLE IF NOT EXISTS，
-- 可安全对已初始化过的数据库重复执行。
--
-- Outbound counterparty (beneficiary) profile "pending capture" map
-- (travel_rule_counterparty_capture_pending). Originally a plain in-memory Map (keyed by fbTxnId) in
-- counterparty-profile-capture-store.js; moved to DB persistence 2026-08-13 — known issue with the
-- in-memory version: if Sumsub's applicantKytTxnCreated / applicantKytTxnApproved webhook happened to
-- arrive during a service-restart window, the pending entry was lost, the counterparty profile (the
-- source='sumsub_verified' rows in travel_rule_counterparty_directory) would never be auto-captured,
-- and this failed silently with no retry — the exact same class of problem
-- travel_rule_hash_sync_pending was fixed for on 2026-08-08; this reuses that same approach. A
-- standalone SQL file, loaded into /docker-entrypoint-initdb.d/ via the extra volume mount added to
-- docker-compose.yml, not mixed into the main init.sql. Uses CREATE TABLE IF NOT EXISTS, safe to
-- re-run against an already-initialized database.

CREATE TABLE IF NOT EXISTS travel_rule_counterparty_capture_pending (
  fb_txn_id             VARCHAR(255) PRIMARY KEY,  -- Fireblocks 交易 ID（txnInfo.txnId），主键 / Fireblocks transaction ID (txnInfo.txnId), primary key
  applicant_id          VARCHAR(64),                -- Sumsub applicantId（发送方），多笔并发待定记录消歧用 / Sumsub applicantId (sender), used to disambiguate multiple concurrent pending entries
  sender_wallet_address      VARCHAR(255),
  counterparty_wallet_address VARCHAR(255),
  currency_code         VARCHAR(64),
  crypto_chain          VARCHAR(64),
  env                   VARCHAR(20),                -- 'sandbox' | 'production'
  client_id             VARCHAR(255),                -- 多租户凭证 clientId（登记时从 requestContext 读取），消费时用同一租户凭证重新包一层 runWithClientId / multi-tenant credential clientId (captured from requestContext at registration), re-wrapped in the same tenant's runWithClientId at consumption time
  kyt_txn_id            VARCHAR(64),                -- Sumsub 侧 KYT/TR 记录 ID，要等 applicantKytTxnCreated webhook 补全 / Sumsub-side KYT/TR record ID, filled in later via the applicantKytTxnCreated webhook
  created_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 按 applicantId 查候选待定记录（kyt_txn_id 尚未补全的），供 applicantKytTxnCreated webhook 消歧用
CREATE INDEX IF NOT EXISTS idx_tr_cp_capture_pending_applicant ON travel_rule_counterparty_capture_pending(applicant_id) WHERE kyt_txn_id IS NULL;

-- 按 kytTxnId 查找（applicantKytTxnApproved webhook 到达时用，此时 kyt_txn_id 已在上一步补全）
CREATE INDEX IF NOT EXISTS idx_tr_cp_capture_pending_kyt_txn ON travel_rule_counterparty_capture_pending(kyt_txn_id) WHERE kyt_txn_id IS NOT NULL;
