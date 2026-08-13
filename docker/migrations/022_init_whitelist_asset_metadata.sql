-- 支持 Fireblocks webhook `internal_wallet.asset.added` / `external_wallet.asset.added` 事件：
-- 两者共用 WalletAssetWebhook 结构（assetId/walletId/walletName/address/tag/activationTime），
-- 只带 assetId、不带链信息，需要额外调用 GET /v1/assets/{assetId} 补充 blockchainId / assetClass，
-- 一并存进白名单地址缓存（fireblocks-whitelist-address-service.js 的 upsertFromWalletAssetAddedEvent()）。
-- 语义与 docker/init_vault_asset_metadata.sql 给 fireblocks_vault_addresses 加的两列完全对称。
-- Supports the Fireblocks webhooks `internal_wallet.asset.added` / `external_wallet.asset.added`:
-- both share the same WalletAssetWebhook shape (assetId/walletId/walletName/address/tag/
-- activationTime), carrying only assetId with no chain info — GET /v1/assets/{assetId} is called
-- separately to fill in blockchainId / assetClass, stored alongside the whitelist address cache row
-- (see upsertFromWalletAssetAddedEvent() in fireblocks-whitelist-address-service.js). Mirrors the
-- same two columns added to fireblocks_vault_addresses in docker/init_vault_asset_metadata.sql.
ALTER TABLE fireblocks_whitelisted_addresses ADD COLUMN IF NOT EXISTS blockchain_id VARCHAR(128);
ALTER TABLE fireblocks_whitelisted_addresses ADD COLUMN IF NOT EXISTS asset_class VARCHAR(32);
