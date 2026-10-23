-- 本公司客户加「白名单管理邮箱」whitelist_notify_email（可为空；多个邮箱用英文分号 ; 分隔，与 notify_email 同规则）。
-- 只用于与白名单相关的邮件：对手方确认链接（含冲突确认）、入金陌生发送方通知及 3 天提醒、白名单沿用邮箱告知。
-- 这些邮件不再发给 notify_email；为空时也不回退到 notify_email，而是只发给完成通知邮箱（带 ACTION NEEDED 提示）。
-- 其余邮件（TR 交易 / SDK 链接 / 出金结果 / onHold 补救等）仍用 notify_email，不变。
-- 注意：已有客户升级后该字段为空，上线前需逐个客户填好，否则白名单邮件只会发给完成通知邮箱。
--
-- Adds the "whitelist management email" whitelist_notify_email to company clients (nullable; several addresses
-- separated by ';', same rule as notify_email). Used only by whitelist-related emails: counterparty confirm links
-- (incl. the conflict confirmation), the inbound unknown-sender notice and its 3-day reminder, and the auto-filled
-- email notice. These no longer go to notify_email; when empty there is NO fallback to notify_email — only the
-- completion mailbox receives them (with an ACTION NEEDED banner). Every other email (TR transaction / SDK link /
-- outbound result / onHold remediation, ...) still uses notify_email, unchanged.
-- Note: existing clients have this empty after the upgrade — fill it in per client before going live, otherwise
-- whitelist emails only reach the completion mailbox.
ALTER TABLE travel_rule_company_clients
  ADD COLUMN IF NOT EXISTS whitelist_notify_email VARCHAR(1000);
