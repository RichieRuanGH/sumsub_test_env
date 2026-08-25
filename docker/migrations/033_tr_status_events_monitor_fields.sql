-- 扩展 travel_rule_status_events 表，支持"TR实时监控"面板按方向/applicantId/fbTxnId 筛选，
-- 并记录每条 webhook 事件对应的具体 travelRuleInfo.status 子状态（原表只存了顶层 webhook type/
-- reviewStatus，子状态此前只在入金+freeze-store命中的场景下临时算出来展示，不落库、不可按此筛选）。
-- 用 ADD COLUMN IF NOT EXISTS，可安全对已初始化过的数据库重复执行。
--
-- Extends travel_rule_status_events to support filtering the "TR real-time monitor" panel by
-- direction/applicantId/fbTxnId, and to record each webhook event's specific travelRuleInfo.status
-- sub-status (the table previously only stored the top-level webhook type/reviewStatus; the
-- sub-status was previously only computed ad hoc for inbound+freeze-store-matched cases for
-- display, never persisted or filterable). Uses ADD COLUMN IF NOT EXISTS, safe to re-run against an
-- already-initialized database.

ALTER TABLE travel_rule_status_events
  ADD COLUMN IF NOT EXISTS applicant_id       VARCHAR(255), -- payload.applicantId
  ADD COLUMN IF NOT EXISTS fb_txn_id          VARCHAR(255), -- payload.kytDataTxnId（我方提交时植入的 txnId 回显，等价于 fbTxnId；手动测试面板产生的记录是合成 txnId，不是真实 Fireblocks 交易）
  ADD COLUMN IF NOT EXISTS direction          VARCHAR(10),  -- 'in' | 'out'，来自 GET .../one 的 data.info.direction
  ADD COLUMN IF NOT EXISTS travel_rule_status VARCHAR(60);  -- travelRuleInfo.status，来自同一次 GET .../one

CREATE INDEX IF NOT EXISTS idx_tr_status_events_applicant  ON travel_rule_status_events(applicant_id);
CREATE INDEX IF NOT EXISTS idx_tr_status_events_fb_txn     ON travel_rule_status_events(fb_txn_id);
CREATE INDEX IF NOT EXISTS idx_tr_status_events_direction  ON travel_rule_status_events(direction);
