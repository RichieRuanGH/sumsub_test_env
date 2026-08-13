-- 白名单地址缓存补上资产对应的网络/链（network），与 fireblocks_vault_addresses 已有的
-- network 列语义一致——同步时按 assetId 查 Fireblocks 支持的资产元数据（nativeAsset）填入，
-- 供前端"📇 白名单地址缓存"列表展示，不需要再靠 asset_id 本身去猜是哪条链。
-- Adds the asset's network/chain (network) to the whitelist address cache, matching the same
-- semantics as the existing network column on fireblocks_vault_addresses — populated at sync time
-- by looking up the asset's Fireblocks metadata (nativeAsset) by assetId, for the "Whitelist
-- Address Cache" frontend list to display without having to guess the chain from asset_id alone.
ALTER TABLE fireblocks_whitelisted_addresses ADD COLUMN IF NOT EXISTS network VARCHAR(64);
