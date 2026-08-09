-- 出金 Travel Rule 链上哈希回传映射表（travel_rule_hash_sync_pending）。
-- 原本是 tr-hash-sync-store.js 里的纯内存 Map（key=fbTxnId），2026-08-08 改为落库持久化——
-- 已知问题：内存实现下，如果 Fireblocks「交易完成」webhook 恰好在服务重启窗口期内到达，
-- 登记记录会丢失，链上哈希永远无法回传给 Sumsub，且不报错、不重试，只能人工用
-- PATCH /api/tr/txns/:txnId/hash 手动补。落库后这条登记记录能跨重启存活。
-- 独立 SQL 文件，随 docker-compose.yml 新增的 volume 挂载条目一并加载到
-- /docker-entrypoint-initdb.d/，不与主 init.sql 混合。用 CREATE TABLE IF NOT EXISTS，
-- 可安全对已初始化过的数据库重复执行。
--
-- Outgoing-transfer Travel Rule on-chain hash sync-back map (travel_rule_hash_sync_pending).
-- Originally a plain in-memory Map (keyed by fbTxnId) in tr-hash-sync-store.js; moved to DB
-- persistence 2026-08-08 — known issue with the in-memory version: if Fireblocks' "transaction
-- completed" webhook happened to arrive during a service-restart window, the pending entry was
-- lost, the on-chain hash could never be synced back to Sumsub, and this failed silently with no
-- retry — requiring manual reconciliation via PATCH /api/tr/txns/:txnId/hash. Persisting to the DB
-- lets the pending entry survive a restart. A standalone SQL file, loaded into
-- /docker-entrypoint-initdb.d/ via the extra volume mount added to docker-compose.yml, not mixed
-- into the main init.sql. Uses CREATE TABLE IF NOT EXISTS, safe to re-run against an
-- already-initialized database.

CREATE TABLE IF NOT EXISTS travel_rule_hash_sync_pending (
  fb_txn_id     VARCHAR(255) PRIMARY KEY,  -- Fireblocks 交易 ID（txnInfo.txnId），主键 / Fireblocks transaction ID (txnInfo.txnId), primary key
  applicant_id  VARCHAR(64),               -- Sumsub applicantId，多笔并发待定记录消歧用 / Sumsub applicantId, used to disambiguate multiple concurrent pending entries
  env           VARCHAR(20),               -- 'sandbox' | 'production'
  client_id     VARCHAR(255),              -- 多租户凭证 clientId（登记时从 requestContext 读取），回传时用同一租户凭证 / multi-tenant credential clientId (captured from requestContext at registration), reused for the same tenant's credential when syncing back
  kyt_txn_id    VARCHAR(64),               -- Sumsub 侧 KYT/TR 记录 ID，分支1提交时已知，分支2要等 applicantKytTxnCreated webhook 补全 / Sumsub-side KYT/TR record ID; known at submission for Branch 1, filled in later via the applicantKytTxnCreated webhook for Branch 2
  txn_hash      VARCHAR(255),              -- 链上交易哈希，等 Fireblocks transaction.status.updated(COMPLETED) webhook 补全 / on-chain transaction hash, filled in later via the Fireblocks transaction.status.updated(COMPLETED) webhook
  status        VARCHAR(20) NOT NULL DEFAULT 'pending', -- 'pending'（等待中）| 'failed'（回传调用失败，保留供人工排查，不再自动重试；若后续同一 fbTxnId 再次触发 kyt_txn_id/txn_hash 更新会自然重新尝试）
                                                          -- 'pending' | 'failed' (the sync-back call failed; kept for manual troubleshooting, not auto-retried — though a later update to kyt_txn_id/txn_hash for the same fbTxnId will naturally re-attempt it)
  last_error    TEXT,                      -- status='failed' 时的错误详情 / error detail when status='failed'
  created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 按 applicantId 查候选待定记录（kyt_txn_id 尚未补全的），供 applicantKytTxnCreated webhook 消歧用
CREATE INDEX IF NOT EXISTS idx_tr_hash_sync_pending_applicant ON travel_rule_hash_sync_pending(applicant_id) WHERE kyt_txn_id IS NULL;
