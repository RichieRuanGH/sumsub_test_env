-- 本公司客户加 source_key：Sumsub Transaction Monitoring 的 Source Key（可为空）。
-- 提交 Travel Rule 交易（POST /resources/applicants/{id}/kyt/txns/-/data）时，只要该交易关联到的
-- 本公司客户这个字段有值，就作为请求体顶层 sourceKey 一并提交，用于在 Sumsub 侧按 Source Key 隔离
-- 交易访问权限；没有值则不提交这个参数（走 Sumsub 默认 source key）。
-- 官方文档只在"提交交易"接口上定义了 sourceKey；POST /resources/tr/sdk/init 没有该参数，不会带。
--
-- Adds source_key to company clients: the Sumsub Transaction Monitoring Source Key (nullable). When
-- submitting a Travel Rule transaction (POST /resources/applicants/{id}/kyt/txns/-/data), if the
-- company client the transaction is associated with has a value here, it is sent as the top-level
-- sourceKey in the request body, to separate transaction access by Source Key on the Sumsub side;
-- with no value the parameter is omitted (Sumsub's default source key applies). The official docs
-- define sourceKey only on the submit-transaction endpoint; POST /resources/tr/sdk/init has no such
-- parameter, so it is never sent there.
ALTER TABLE travel_rule_company_clients
  ADD COLUMN IF NOT EXISTS source_key VARCHAR(255);
