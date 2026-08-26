-- travel_rule_company_client_vaults 的唯一约束加入 currency_code：同一个地址在 Fireblocks 里
-- 完全可能同时承载多种资产（典型的是 EVM 系链——同一个 0x 地址既收 ETH 又收该链上任意 ERC20
-- 代币），原来只按 (company_client_id, fireblocks_vault_account_id, address) 去重，导致给同一个
-- 地址绑定第二种资产时，ON CONFLICT 会直接覆盖第一条记录的 asset_id/currency_code/crypto_chain，
-- "手动添加 Payment"（步骤3第一种方式）列表因此只显示得出最后绑的那一种资产——之前绑的那条记录
-- 本身在数据库里被覆盖丢失，不只是前端显示问题；"从 Vault 地址缓存选择绑定"（步骤3第二种方式）
-- 不受影响，因为它读的 fireblocks_vault_addresses 缓存表本来就是按 (address, asset_id, workspace)
-- 三个维度去重的，两个列表因此可能出现不一致（缓存表这边显示两种资产都已同步，Payment 列表这边
-- 却只看到一条）。跟交易对手地址簿之前同一类 bug 的修复手法一致（见
-- docker/init_counterparty_directory_asset_dedup.sql）。
--
-- 用 COALESCE(currency_code, '') 是因为 PostgreSQL 的 UNIQUE 约束/索引把 NULL 视为互不相同，
-- 不这样处理的话两条 currency_code 都是 NULL 的记录不会被判定为冲突；company_client_id/
-- fireblocks_vault_account_id/address 三列维持原样不加 COALESCE——它们对 bankCard/bankAccount/
-- eWallet 等非 cryptoWallet 类型本来就恒为 NULL，加 COALESCE 反而会让不同的非 crypto 记录之间
-- 意外冲突，这不是本次要修的问题。
--
-- Adds currency_code to travel_rule_company_client_vaults' uniqueness: the same address can
-- genuinely carry multiple assets in Fireblocks (the typical case being EVM-family chains — one 0x
-- address receives both ETH and any ERC20 token on that chain) — deduping only on
-- (company_client_id, fireblocks_vault_account_id, address) meant binding a second asset to the same
-- address would have ON CONFLICT silently overwrite the first record's asset_id/currency_code/
-- crypto_chain, so the "manually add Payment" list (step 3's first method) only ever showed the most
-- recently bound asset — the earlier binding was actually overwritten and lost in the database, not
-- merely a frontend display issue; "bind from Vault address cache" (step 3's second method) is
-- unaffected, since it reads the fireblocks_vault_addresses cache table, which already dedups on
-- (address, asset_id, workspace) — so the two lists could disagree (the cache side shows both assets
-- synced, the Payment list side only shows one). Same class of bug, same fix approach as the
-- counterparty directory's earlier fix (see docker/init_counterparty_directory_asset_dedup.sql).
--
-- COALESCE(currency_code, '') is used because PostgreSQL UNIQUE constraints/indexes treat NULLs as
-- always distinct — without it, two rows both having a NULL currency_code would never be judged as
-- conflicting; company_client_id/fireblocks_vault_account_id/address are left as plain columns,
-- unwrapped — they're already always NULL for non-cryptoWallet types (bankCard/bankAccount/eWallet
-- etc.), and wrapping them in COALESCE too would make different non-crypto records collide with each
-- other unintentionally, which isn't the problem being fixed here.
ALTER TABLE travel_rule_company_client_vaults
  DROP CONSTRAINT IF EXISTS travel_rule_company_client_va_company_client_id_fireblocks__key;

DROP INDEX IF EXISTS uq_tr_company_client_vaults_binding;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tr_company_client_vaults_binding
  ON travel_rule_company_client_vaults (company_client_id, fireblocks_vault_account_id, address, COALESCE(currency_code, ''));
