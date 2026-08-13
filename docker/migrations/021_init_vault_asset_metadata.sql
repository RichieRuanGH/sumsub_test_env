-- 支持 Fireblocks webhook `vault_account.asset.added` 事件：该事件只带 assetId，不带链信息，
-- 需要额外调用 GET /v1/assets/{assetId} 补充 blockchainId / assetClass，一并存进 Vault 地址缓存
-- （fireblocks-vault-address-service.js 的 upsertFromAssetAddedEvent()），供后续自动绑定/展示使用。
-- Supports the Fireblocks webhook `vault_account.asset.added` event: the event only carries
-- assetId, no chain info — GET /v1/assets/{assetId} is called separately to fill in
-- blockchainId / assetClass, stored alongside the existing Vault address cache row (see
-- upsertFromAssetAddedEvent() in fireblocks-vault-address-service.js) for later auto-binding/display.
ALTER TABLE fireblocks_vault_addresses ADD COLUMN IF NOT EXISTS blockchain_id VARCHAR(128);
ALTER TABLE fireblocks_vault_addresses ADD COLUMN IF NOT EXISTS asset_class VARCHAR(32);
