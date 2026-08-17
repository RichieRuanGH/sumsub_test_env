-- 交易对手地址簿去重索引补上 currency_code：同一钱包地址在 Fireblocks 里可能按不同资产/链
-- 分别加白（同一 EVM 地址常见于多条兼容链，各自单独加白名单条目），syncWallets() 会为每个
-- (wallet, asset) 组合各调一次 upsertFromWhitelist()，此前的唯一索引不含 currency_code，
-- 导致同一地址不同资产的白名单条目在地址簿里互相覆盖——只留得住"最后同步"的那条标签/币种信息，
-- 且 External/Internal 两组同步在 syncAddresses() 里是并发跑的（Promise.all），谁先谁后不确定。
--
-- 纳入 COALESCE(currency_code, '') 后，同一钱包地址的不同资产各自独立成行，互不覆盖；
-- upsertFromWhitelist()/upsertVerifiedEntry() 的 ON CONFLICT 目标同步更新（见
-- counterparty-directory-service.js）——manual 手动录入本身也因此受益，不再会在为同一钱包
-- 录入不同资产的第二条记录时撞上唯一索引报错（原索引下这是会直接抛错的，因为 createEntry()
-- 是纯 INSERT、没有 ON CONFLICT 兜底）。
--
-- The counterparty directory's dedup index gains currency_code: the same wallet address can be
-- whitelisted separately per asset/chain in Fireblocks (a single EVM address is commonly
-- whitelisted individually across several compatible chains), and syncWallets() calls
-- upsertFromWhitelist() once per (wallet, asset) pair — the previous index didn't include
-- currency_code, so whitelist entries for the same address but different assets kept overwriting
-- each other in the directory, leaving only whichever was synced last; syncAddresses() also runs
-- the External/Internal wallet sync groups concurrently (Promise.all), so which one "wins" wasn't
-- even deterministic.
--
-- Folding in COALESCE(currency_code, '') lets different assets on the same wallet address coexist
-- as independent rows; upsertFromWhitelist()/upsertVerifiedEntry()'s ON CONFLICT targets are updated
-- to match (see counterparty-directory-service.js) — manual entries also benefit, no longer hitting
-- a unique-index violation when staff enters a second record for the same wallet under a different
-- asset (previously createEntry() is a plain INSERT with no ON CONFLICT fallback, so this used to
-- throw outright).
DROP INDEX IF EXISTS uq_tr_cp_directory_dedup;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tr_cp_directory_dedup
  ON travel_rule_counterparty_directory (COALESCE(applicant_id, ''), COALESCE(client_id, ''), wallet_address, COALESCE(currency_code, ''), env, source);
