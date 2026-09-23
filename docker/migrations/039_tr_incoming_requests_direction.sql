-- 入金预检表补记 Sumsub 返回的权威方向/类型，并清理历史脏数据。
--
-- 背景：travel_rule_incoming_requests 的设计前提是"表里只可能是入金预检"，因此没有 direction 列。
-- 但 incoming-transfer-service.js 的登记入口从不校验方向，出金记录同样会被登记进来（判断"是不是
-- 我方自主提交"只查 freeze-store，而 freeze-store 的 kytTxnId/'app:' 两个 key 只有入金冻结路径
-- 才写，出金永远命中不了）。登记时 applicant 被当作我方、counterparty 被当作对方，对出金正好反了，
-- 于是我方发送地址存进 destination_wallet、对方接收地址存进 origin_wallet；日后同一地址对的真实
-- 入金到账时 findMatch 正好命中这条出金行，导致误冻结（脏行未 approved）或误放行（脏行已 approved）。
--
-- 这两列把 Sumsub /one 返回的 data.info.direction 与 data.type 固化下来，让脏数据从此可被直接查出，
-- 而不是只能靠 JOIN 出金提交表反推。
--
-- Records the authoritative direction/type returned by Sumsub on the inbound precheck table, and
-- cleans up historical bad rows. See the Chinese note above for the full chain.

ALTER TABLE travel_rule_incoming_requests
  ADD COLUMN IF NOT EXISTS direction   VARCHAR(10),   -- Sumsub data.info.direction：预检记录应恒为 'in' / should always be 'in'
  ADD COLUMN IF NOT EXISTS record_type VARCHAR(20);   -- Sumsub data.type：应为 'travelRule' / should be 'travelRule'

-- 历史行方向未知，逐条回填代价高且需调用 Sumsub；这里只把能本地确定的部分标出来：
-- 凡是能在出金提交表里按 response_body->>'id' 对上的，就是被误登记的出金记录。
-- Historical rows have unknown direction. Rather than calling Sumsub per row, mark only what can be
-- determined locally: any row whose kyt_txn_id matches an outbound submission is a misregistered one.
UPDATE travel_rule_incoming_requests r
   SET direction = 'out'
  FROM travel_rule_direct_submissions d
 WHERE d.response_body->>'id' = r.kyt_txn_id
   AND d.direction = 'out'
   AND r.direction IS NULL;

-- 已被误登记的出金行必须从匹配池里摘掉，否则真实入金仍会撞上它们。
-- 不删除行（保留审计痕迹），改为占位 matched_fb_txn_id —— findMatch 的 WHERE 里有
-- matched_fb_txn_id IS NULL，占位后这些行永远不再参与匹配。
-- Misregistered outbound rows must leave the matching pool or genuine deposits will still hit them.
-- Rows are kept for the audit trail; setting a sentinel matched_fb_txn_id excludes them, since
-- findMatch filters on matched_fb_txn_id IS NULL.
UPDATE travel_rule_incoming_requests
   SET matched_fb_txn_id = 'excluded:outbound-misregistered',
       updated_at        = NOW()
 WHERE direction = 'out'
   AND matched_fb_txn_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_tr_incoming_req_direction
  ON travel_rule_incoming_requests(direction);
