-- 迁移：travel_rule_company_client_vaults 支持 Sumsub Add Payment Method 全部 5 种类型
-- （原表定义见 init_company_outbound.sql；本文件只对已存在的旧表补列，供已初始化过的
-- 数据库升级用，全部使用 ADD COLUMN IF NOT EXISTS 保证可重复执行）。
-- 字段设计依据 https://docs.sumsub.com/reference/add-payment-method 各类型的必填字段。
--
-- Migration: travel_rule_company_client_vaults gains support for all 5 Sumsub Add Payment Method
-- types (the canonical table definition lives in init_company_outbound.sql; this file only adds
-- columns to an already-existing table, for upgrading a previously-initialized database — every
-- statement uses ADD COLUMN IF NOT EXISTS so it's safe to re-run).
-- Field design follows the required fields per type at
-- https://docs.sumsub.com/reference/add-payment-method.
ALTER TABLE travel_rule_company_client_vaults
  ADD COLUMN IF NOT EXISTS payment_type  VARCHAR(200) NOT NULL DEFAULT 'cryptoWallet',
  ADD COLUMN IF NOT EXISTS currency_code VARCHAR(200),
  ADD COLUMN IF NOT EXISTS crypto_chain  VARCHAR(200),
  ADD COLUMN IF NOT EXISTS full_name     VARCHAR(255),
  ADD COLUMN IF NOT EXISTS valid_until   VARCHAR(200),
  ADD COLUMN IF NOT EXISTS sub_type      VARCHAR(64);

-- 已存在数据库升级到本迁移的更早版本时列宽仍是 20，需要显式放宽
-- If a database already upgraded via an earlier version of this migration, the columns are still
-- width 20 and need widening explicitly
ALTER TABLE travel_rule_company_client_vaults ALTER COLUMN payment_type  TYPE VARCHAR(200);
ALTER TABLE travel_rule_company_client_vaults ALTER COLUMN currency_code TYPE VARCHAR(200);
ALTER TABLE travel_rule_company_client_vaults ALTER COLUMN crypto_chain  TYPE VARCHAR(200);
ALTER TABLE travel_rule_company_client_vaults ALTER COLUMN valid_until   TYPE VARCHAR(200);
