-- 交易对手地址簿去重索引再补上 wallet_id：上一版（init_counterparty_directory_asset_dedup.sql）
-- 只把 currency_code 纳入去重键，解决了"同一地址按不同资产分别加白"互相覆盖的问题，但没解决
-- "同一地址+同一资产，被两个不同的 Fireblocks 白名单钱包（不同 wallet_id/不同标签）各自加白"
-- 这种情况——这在真实环境里确实存在（同一地址被标成"External Treasury Wallet"和"Internal
-- Whitelist"两个不同名字分别加白），此前这种情况一样会互相覆盖，只是从"按资产覆盖"变成了
-- "按 wallet_id 覆盖"，本质是同一类问题在另一个维度上的翻版。
--
-- 加一列 wallet_id（只有 source='whitelist' 的行才会有值，其它 source 恒为 NULL），纳入去重键
-- 后，同一地址+同一资产、但来自不同 Fireblocks 白名单钱包的记录，各自独立成行，都完整保留在
-- 地址簿里，不再互相覆盖丢数据；后续要不要把两者关联到同一个本公司客户、要不要合并成同一个
-- 对手方身份，交给运营在"📋 已录入的对手方"列表里人工判断，不在同步阶段替他们做主。
--
-- The counterparty directory's dedup index gains wallet_id: the previous patch
-- (init_counterparty_directory_asset_dedup.sql) folded in currency_code, fixing the "same address
-- whitelisted separately per asset" overwrite problem, but not "the same address AND asset
-- whitelisted under two different Fireblocks wallets (different wallet_id / different labels)" —
-- a case that genuinely exists in this environment (the same address labeled both "External
-- Treasury Wallet" and "Internal Whitelist" under two separate whitelist entries). This used to
-- overwrite just the same way, only keyed on wallet_id instead of asset — the same class of bug in
-- a different dimension.
--
-- Adding a wallet_id column (populated only for source='whitelist' rows; always NULL for every
-- other source) and folding it into the dedup key lets entries for the same address+asset but
-- different Fireblocks wallets coexist as independent rows, fully preserved in the directory
-- instead of silently overwriting each other. Whether to link them to the same company client or
-- treat them as the same real-world counterparty identity is left for staff to decide manually in
-- the "Entered Counterparties" list — the sync step no longer decides that on their behalf.
ALTER TABLE travel_rule_counterparty_directory ADD COLUMN IF NOT EXISTS wallet_id VARCHAR(128);

CREATE INDEX IF NOT EXISTS idx_tr_cp_directory_wallet_id ON travel_rule_counterparty_directory(wallet_id);

DROP INDEX IF EXISTS uq_tr_cp_directory_dedup;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tr_cp_directory_dedup
  ON travel_rule_counterparty_directory (
    COALESCE(applicant_id, ''), COALESCE(client_id, ''), wallet_address,
    COALESCE(currency_code, ''), COALESCE(wallet_id, ''), env, source
  );
