-- 入金 After Deposit 冻结映射的持久化版本：freeze-store.js 里的进程内存 Map（服务重启即丢失，
-- 已知限制，见项目其它文档多处记录）现在同步写入这张表；应用启动时会从这张表把仍处于
-- frozen=true 状态的行重新加载回 freeze-store.js 的 Map（见 src/index.js），使冻结映射能够
-- 跨重启存活——重启前已冻结但 TR 还没出结果的交易，重启后收到 Sumsub 的审核结果 webhook
-- 时依然能正确解冻，不会因为内存丢失而变成"冻结了但再也解不开，只能靠人工查询/解冻面板处理"。
--
-- 与 travel_rule_fireblocks_transactions 的 frozen/frozen_at/unfrozen_at 等字段是两个不同用途的
-- 记录：那边是每笔交易的完整历史快照（供「交易记录查询」面板展示），这里是"当前仍需要监听
-- Sumsub 审核结果、以决定是否解冻"的活跃工作队列，按 kyt_txn_id/applicant_id 反查用。
--
-- Persistent version of the inbound After Deposit freeze mapping: the in-process in-memory Map in
-- freeze-store.js (lost on service restart, a known limitation documented elsewhere in this
-- project) is now also written to this table; on app startup, rows still in frozen=true state are
-- reloaded back into freeze-store.js's Map (see src/index.js), letting the freeze mapping survive
-- a restart — a transaction frozen before a restart, whose TR hadn't resolved yet, can still be
-- correctly unfrozen once Sumsub's review-outcome webhook arrives after the restart, instead of
-- becoming permanently stuck frozen (fixable only via the manual query/unfreeze panel) due to lost
-- in-memory state.
--
-- Distinct in purpose from travel_rule_fireblocks_transactions's frozen/frozen_at/unfrozen_at
-- columns: that table is a full historical snapshot per transaction (for the "transaction query"
-- panel); this one is the active work queue of "still waiting on a Sumsub review outcome to decide
-- whether to unfreeze", looked up by kyt_txn_id/applicant_id.
CREATE TABLE IF NOT EXISTS travel_rule_inbound_freezes (
  id              SERIAL PRIMARY KEY,
  fb_txn_id       VARCHAR(255) UNIQUE NOT NULL,
  kyt_txn_id      VARCHAR(64),                  -- 直接 API 方式立即已知；WebSDK 降级方式此时为空 / known immediately for the direct API path; empty for the WebSDK fallback path at this point
  applicant_id    VARCHAR(64),                  -- WebSDK 降级方式的反查键（kyt_txn_id 为空时用它匹配）/ the lookup key for the WebSDK fallback path (matched on when kyt_txn_id is empty)
  direction       VARCHAR(10) NOT NULL DEFAULT 'in',
  workspace_id    VARCHAR(128),                 -- 自动解冻时用于选择正确的 Fireblocks API Key/私钥 / used to pick the correct Fireblocks API Key/private key when auto-unfreezing
  frozen          BOOLEAN NOT NULL DEFAULT true,
  frozen_at       TIMESTAMP,
  unfrozen_at     TIMESTAMP,
  tr_on_hold_at   TIMESTAMP,
  tr_rejected_at  TIMESTAMP,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_inbound_freezes_kyt       ON travel_rule_inbound_freezes(kyt_txn_id);
CREATE INDEX IF NOT EXISTS idx_tr_inbound_freezes_applicant ON travel_rule_inbound_freezes(applicant_id);
CREATE INDEX IF NOT EXISTS idx_tr_inbound_freezes_active    ON travel_rule_inbound_freezes(frozen);
