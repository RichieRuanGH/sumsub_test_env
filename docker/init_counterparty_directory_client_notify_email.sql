-- 对手方地址簿加 client_notify_email：对方（对手方客户）接收"钱包归属确认链接"的邮箱（可为空）。
-- 出/入金交易 onHold 且需要确认钱包归属时，按对手方钱包地址匹配到地址簿条目后，把验证链接发给这个
-- 邮箱（而不是我方本公司客户的 notify_email），让对方确认该钱包归属于他。
-- 白名单同步（upsertFromWhitelist）不读写此列，不会覆盖运营手填的值。
--
-- Adds client_notify_email to the counterparty directory: the mailbox of the counterparty (the other
-- side's customer) that receives the "wallet ownership confirmation link" (nullable). When an
-- outbound/inbound transaction is on hold and needs wallet-ownership confirmation, the directory
-- entry is matched by the counterparty wallet address and the verification link is sent to this
-- mailbox (instead of our own company client's notify_email), so the counterparty confirms the
-- wallet is theirs. The whitelist sync (upsertFromWhitelist) neither reads nor writes this column,
-- so a staff-entered value is never overwritten.
ALTER TABLE travel_rule_counterparty_directory
  ADD COLUMN IF NOT EXISTS client_notify_email VARCHAR(255);
