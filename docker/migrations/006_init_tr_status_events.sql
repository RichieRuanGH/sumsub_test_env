-- Travel Rule 状态记录表：记录 Sumsub 就某笔 KYT/Travel Rule 交易返回的各类状态事件
-- （webhook 推送、人工状态查询、人工审批/拒绝、生成 WebSDK 验证链接），供合规人员在
-- 管理面板回溯一笔交易的完整状态变化历史。独立 SQL 文件，随 docker-compose.yml 新增的
-- volume 挂载条目一并加载到 /docker-entrypoint-initdb.d/，不与主 init.sql 混合。
-- 用 CREATE TABLE IF NOT EXISTS，可安全对已初始化过的数据库重复执行。
--
-- Travel Rule status-event table: records the various status events Sumsub returns for a given
-- KYT/Travel Rule transaction (webhook pushes, manual status queries, manual approve/reject,
-- WebSDK verification link generation), so compliance staff can retrace a transaction's full
-- status history from the admin panel. A standalone SQL file, loaded into
-- /docker-entrypoint-initdb.d/ via the extra volume mount added to docker-compose.yml, not mixed
-- into the main init.sql. Uses CREATE TABLE IF NOT EXISTS, safe to re-run against an
-- already-initialized database.

CREATE TABLE IF NOT EXISTS travel_rule_status_events (
  id             SERIAL PRIMARY KEY,
  kyt_txn_id     VARCHAR(255) NOT NULL,  -- Sumsub 分配的 KYT/TR 记录 ID / Sumsub-assigned KYT/TR record ID
  txn_id         VARCHAR(255),           -- 调用方自定义 txnId（data.txnId），若已知 / caller-supplied txnId (data.txnId), if known
  env            VARCHAR(20),            -- 'sandbox' | 'production'
  event_type     VARCHAR(30) NOT NULL,   -- 'webhook' | 'status_query' | 'approve' | 'reject' | 'websdk_link'
  webhook_type   VARCHAR(60),            -- 来源为 webhook 时，Sumsub payload.type 原始值 / Sumsub payload.type, when the source is a webhook
  review_status  VARCHAR(60),            -- reviewStatus 或等价的状态标识 / reviewStatus or an equivalent status marker
  review_answer  VARCHAR(20),            -- 'GREEN' | 'RED'（若适用）/ 'GREEN' | 'RED' (if applicable)
  raw_payload    JSONB,                  -- 原始 webhook payload / API 响应，完整落盘供排查 / raw webhook payload or API response, kept in full for troubleshooting
  created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_status_events_kyt_txn ON travel_rule_status_events(kyt_txn_id);
CREATE INDEX IF NOT EXISTS idx_tr_status_events_txn_id  ON travel_rule_status_events(txn_id);
CREATE INDEX IF NOT EXISTS idx_tr_status_events_created ON travel_rule_status_events(created_at DESC);
