-- 支持每个本公司客户配置多个通知邮箱（英文分号 ; 分隔，见
-- src/services/company-client-service.js 的 validateNotifyEmail() / modules/src/notification 的
-- formatRecipients()）。VARCHAR(255) 对多个邮箱地址拼接容易不够用，放宽到 VARCHAR(1000)
-- （约可容纳 15-20 个典型长度的邮箱，留足余量，不用无限制的 TEXT）。
-- Supports multiple notification emails per company client (semicolon-separated, see
-- validateNotifyEmail() in src/services/company-client-service.js / formatRecipients() in
-- modules/src/notification). VARCHAR(255) is too tight once multiple addresses are concatenated;
-- widened to VARCHAR(1000) (room for roughly 15-20 typical-length addresses) rather than an
-- unbounded TEXT column.
ALTER TABLE travel_rule_company_clients ALTER COLUMN notify_email TYPE VARCHAR(1000);
