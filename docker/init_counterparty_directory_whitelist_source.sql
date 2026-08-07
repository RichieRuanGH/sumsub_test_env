-- 交易对手地址簿新增第三种来源 source='whitelist'（Fireblocks 白名单地址缓存同步时自动写入，
-- 见 fireblocks-whitelist-address-service.js 的 syncWallets()）。
--
-- 原唯一索引 uq_tr_cp_directory_dedup 是 (COALESCE(applicant_id,''), wallet_address, env)——
-- source='manual' 和 source='whitelist' 的行都没有 applicant_id（都是空字符串），如果不把
-- source 也纳入唯一索引，同一个钱包地址已经有人工录入的条目时，白名单同步会因为撞上同一个
-- 索引键而失败/覆盖掉人工录入的数据。加入 source 后：同一个钱包地址可以同时有一条人工条目
-- 和一条白名单条目并存，互不覆盖；白名单条目本身按 (wallet_address, env, source='whitelist')
-- 去重，重复同步只会更新而不会插入新行。
--
-- Adds a third directory source, source='whitelist' (auto-written when the Fireblocks whitelist
-- address cache syncs, see syncWallets() in fireblocks-whitelist-address-service.js).
--
-- The original uq_tr_cp_directory_dedup unique index is
-- (COALESCE(applicant_id,''), wallet_address, env) — both source='manual' and source='whitelist'
-- rows have no applicant_id (both coalesce to an empty string), so without including source in the
-- unique index, syncing a whitelist entry for a wallet address that already has a manual entry
-- would collide on the same index key and fail/overwrite the manual data. Including source means
-- the same wallet address can have both a manual entry and a whitelist entry coexisting without
-- overwriting each other; the whitelist entry itself dedupes on
-- (wallet_address, env, source='whitelist'), so re-syncing updates rather than inserting a new row.
DROP INDEX IF EXISTS uq_tr_cp_directory_dedup;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tr_cp_directory_dedup
  ON travel_rule_counterparty_directory (COALESCE(applicant_id, ''), wallet_address, env, source);
