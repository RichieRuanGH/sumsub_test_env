-- 把出金受益人自动捕获档案（travel_rule_counterparty_profiles，Sumsub 验证过）合并进交易对手
-- 地址簿（travel_rule_counterparty_directory，人工维护），用 source 字段标记来源，取代原来
-- "两张表、两套查询逻辑、结果手动拼装成同一形状"的做法。
-- Merges the outbound counterparty auto-captured profiles (travel_rule_counterparty_profiles,
-- Sumsub-verified) into the counterparty address book (travel_rule_counterparty_directory,
-- manually maintained), tagging provenance with a source column — replacing the previous "two
-- tables, two query paths, results manually reshaped into the same object" approach.
--
-- 新 init sql 只在 docker-entrypoint-initdb.d 首次初始化空卷时生效，对已存在的 DB 卷需手动
-- docker exec sumsub-postgres psql ... -f 应用（本项目一贯的已知限制，见 project_architecture 记忆）。
-- A new init sql file only runs automatically on a fresh empty volume via
-- docker-entrypoint-initdb.d; on an already-initialized volume it must be applied manually via
-- docker exec sumsub-postgres psql ... -f (a long-standing, known limitation of this project).

ALTER TABLE travel_rule_counterparty_directory
  ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'manual',
  -- 'manual'（人工在「交易对手地址簿」页录入，未经 Sumsub 验证）|
  -- 'sumsub_verified'（出金 WebSDK 分支被 Sumsub 审核通过后自动捕获，见
  -- counterparty-profile-capture-service.js）
  ADD COLUMN IF NOT EXISTS applicant_id VARCHAR(64),
  -- 仅 source='sumsub_verified' 时有值：这份档案是为哪个本方 applicant 捕获的（同一钱包被不同
  -- 本方客户各自转账时，各自捕获出独立的一条记录，互不覆盖，见下面唯一索引的调整）
  ADD COLUMN IF NOT EXISTS sender_wallet_address VARCHAR(255);
  -- 仅 source='sumsub_verified' 时有值：捕获时的发送方钱包地址，仅供展示参考

-- 原 UNIQUE(wallet_address, env) 假设同一钱包全局只需要一条记录；引入 source='sumsub_verified' 后，
-- 同一个对手方钱包可能被本方多个不同 applicant 各自转账、各自捕获出互相独立的一条记录（每条记录
-- 描述的是"这个 applicant 与这个钱包"的关系，不是钱包本身的全局属性）。改成按
-- (COALESCE(applicant_id,''), wallet_address, env) 去重：
--   人工录入（applicant_id 为空）→ 每个钱包仍然只允许一条，与原语义完全一致
--   Sumsub 自动捕获（applicant_id 有值）→ 每个 (applicant, 钱包) 组合各自一条，不同 applicant 互不冲突
-- 与 fireblocks_vault_addresses / fireblocks_whitelisted_addresses 里 workspace_id 的
-- COALESCE(..,'') 处理是同一套已验证过的模式（见 project_architecture 记忆 2026-08-04 记录）。
ALTER TABLE travel_rule_counterparty_directory
  DROP CONSTRAINT IF EXISTS travel_rule_counterparty_directory_wallet_address_env_key;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tr_cp_directory_dedup
  ON travel_rule_counterparty_directory (COALESCE(applicant_id, ''), wallet_address, env);

CREATE INDEX IF NOT EXISTS idx_tr_cp_directory_applicant ON travel_rule_counterparty_directory(applicant_id);
CREATE INDEX IF NOT EXISTS idx_tr_cp_directory_source    ON travel_rule_counterparty_directory(source);

-- 一次性迁移 travel_rule_counterparty_profiles 里已有的历史数据；ON CONFLICT DO NOTHING 防止
-- 重复执行本脚本时重复插入。迁移后旧表原样保留（不删除、不再写入）——删表是有损操作，留给
-- 之后确认过没有其它依赖后再手动清理。
-- One-time migration of existing rows from travel_rule_counterparty_profiles; ON CONFLICT DO
-- NOTHING makes re-running this script safe. The old table is left in place as-is after migration
-- (not dropped, no longer written to) — dropping a table is a lossy operation, left for a later
-- manual cleanup once confirmed nothing else depends on it.
INSERT INTO travel_rule_counterparty_directory
  (source, applicant_id, sender_wallet_address, wallet_address, counterparty_type,
   counterparty_info, vasp_internal_id, currency_code, crypto_chain, env, created_at)
SELECT 'sumsub_verified', applicant_id, sender_wallet_address, counterparty_wallet_address,
       counterparty_type, counterparty_info, counterparty_vasp_internal_id, currency_code,
       crypto_chain, env, created_at
FROM travel_rule_counterparty_profiles
ON CONFLICT (COALESCE(applicant_id, ''), wallet_address, env) DO NOTHING;
