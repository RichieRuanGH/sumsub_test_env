-- 给 travel_rule_fireblocks_transactions.tr_txn_id 补一个索引——这一列此前完全没有索引，
-- 靠它反查的调用方（unhosted-wallet-service.js 的 findByTrTxnId()，以及"TR实时监控"面板筛选
-- "是否由真实 Fireblocks 交易触发"时新增的 JOIN）都会做全表扫描。用部分索引排除 NULL——
-- WebSDK 分支在 Sumsub KYT 记录生成前这一列本来就是空的，索引这些行没有意义。
-- 用 IF NOT EXISTS，可安全对已初始化过的数据库重复执行。
--
-- Adds an index on travel_rule_fireblocks_transactions.tr_txn_id — this column previously had no
-- index at all, so callers looking it up (unhosted-wallet-service.js's findByTrTxnId(), and the new
-- JOIN added for the "TR real-time monitor" panel's "was this actually triggered by a real
-- Fireblocks transaction" filter) were doing full table scans. A partial index excluding NULLs —
-- the WebSDK branch's row genuinely has no value here before the Sumsub KYT record is generated, so
-- indexing those rows serves no purpose. Uses IF NOT EXISTS, safe to re-run against an
-- already-initialized database.

CREATE INDEX IF NOT EXISTS idx_fb_txn_tr_txn_id
  ON travel_rule_fireblocks_transactions(tr_txn_id)
  WHERE tr_txn_id IS NOT NULL;
