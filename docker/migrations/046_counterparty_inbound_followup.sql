-- 入金陌生发送方的后续跟进：记录"请先建白名单"通知和提醒各发过没有（各最多一次，去重用），并给地址加一个
-- 小写表达式索引——0x 开头的 EVM 地址在匹配时忽略大小写（checksum 大小写写法不同不应该匹配不上）。
--
-- Follow-up for inbound deposits from an unknown sender: records whether the "please create a whitelist
-- first" notice and the reminder were sent (at most once each, used for dedup), and adds a lowercase
-- expression index on the address — 0x-prefixed EVM addresses are matched case-insensitively (a different
-- checksum casing must not cause a miss).
ALTER TABLE travel_rule_counterparty_directory
  ADD COLUMN IF NOT EXISTS inbound_notice_sent_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS inbound_reminder_sent_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_tr_cp_directory_wallet_lower
  ON travel_rule_counterparty_directory (lower(wallet_address));
