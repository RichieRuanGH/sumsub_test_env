-- 交易对手地址簿补上租户隔离字段 client_id，修复此前只按 (wallet_address, env) 匹配、
-- 不区分租户的跨租户串号风险：多租户凭证体系（sumsub_credentials 表，clientId+env）下，
-- 同一个 env（如 production）可能对应多个互不相关的 Sumsub 账号；此前 findEntryByWallet()/
-- findVerifiedProfile() 只按 (wallet, env) 匹配，A 租户手动录入的对手方身份可能被 B 租户的
-- 出/入金自动化误当成自己的合规数据使用。
--
-- client_id 允许为 NULL：历史数据 / 未配置任何多租户凭证的单租户部署都不受影响——写入时
-- requestContext.getCurrentClientId() 读不到值就存 NULL，查询时当前请求也没有 clientId 上下文
-- 时直接退化为原有的纯 (wallet, env) 匹配，行为完全不变（业务逻辑见
-- src/services/counterparty-directory-service.js）。
--
-- Adds a tenant-isolation column (client_id) to the counterparty directory, fixing the
-- cross-tenant risk of the previous (wallet_address, env)-only matching: under the multi-tenant
-- credential system (sumsub_credentials table, clientId+env), the same env (e.g. production) may
-- map to several unrelated Sumsub accounts; findEntryByWallet()/findVerifiedProfile() previously
-- matched purely by (wallet, env), so a counterparty identity manually entered under Tenant A could
-- get mistakenly used as Tenant B's compliance data during outbound/inbound automation.
--
-- client_id is nullable: historical data / single-tenant deployments with no multi-tenant
-- credentials configured are unaffected — write paths store NULL when
-- requestContext.getCurrentClientId() has no value, and read paths degrade to the original plain
-- (wallet, env) match when the current request also has no clientId context (see the business logic
-- in src/services/counterparty-directory-service.js).
ALTER TABLE travel_rule_counterparty_directory ADD COLUMN IF NOT EXISTS client_id VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_tr_cp_directory_client_id ON travel_rule_counterparty_directory(client_id);

-- 去重索引纳入 client_id：此前 (COALESCE(applicant_id,''), wallet_address, env, source) 没有区分
-- 租户，两个不同租户各自同步/录入同一个钱包地址会互相覆盖对方的数据；改成把 client_id 也纳入
-- COALESCE(...,'') 表达式（与本项目一贯处理可空唯一列的方式一致，见 workspace_id 的先例），
-- 让不同租户的同一钱包地址各自独立存一行。
--
-- The dedup index now includes client_id: the previous
-- (COALESCE(applicant_id,''), wallet_address, env, source) didn't distinguish tenants, so two
-- different tenants syncing/entering the same wallet address would overwrite each other's data.
-- Folding client_id into the COALESCE(...,'') expression (consistent with this project's existing
-- pattern for nullable unique columns, see the workspace_id precedent) lets the same wallet address
-- under different tenants coexist as independent rows.
DROP INDEX IF EXISTS uq_tr_cp_directory_dedup;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tr_cp_directory_dedup
  ON travel_rule_counterparty_directory (COALESCE(applicant_id, ''), COALESCE(client_id, ''), wallet_address, env, source);
