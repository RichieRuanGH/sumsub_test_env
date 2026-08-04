'use strict';
/**
 * Fireblocks 白名单地址缓存服务：External Wallet / Internal Wallet 的
 * (workspace, walletType, walletId, assetId) → address 映射本地缓存。
 *
 * 背景：同一笔 Fireblocks 转账若目标不是"我方 Vault 账户"而是一个已加入白名单的 External
 * Wallet(第三方地址簿条目)或 Internal Wallet(常见于跨 Workspace/跨组织但同属 Fireblocks
 * 的转账，把对方 Workspace 的 Vault 登记为"内部钱包")，webhook payload 里的 source/
 * destination 只会带 { type, id, name, subType }，没有原始链上地址——这正是出金自动化断链
 * 问题的根因(见 fireblocks-transaction-service.js 的 resolveAddress())。Fireblocks 对
 * 白名单条目同样有实时查询接口(GET /v1/external_wallets/{id}/{assetId}、
 * /v1/internal_wallets/{id}/{assetId})，但为了在实时查询失败(未配置对应 Workspace 凭证、
 * 接口临时不可用等)时仍能兜底解析，这里同样维护一份本地缓存，通过手动"同步"触发更新
 * (与 fireblocks-vault-address-service.js 保持同样的交互约定——项目内没有后台定时任务基础设施)。
 *
 * Fireblocks whitelist-address cache service: a local (workspace, walletType, walletId, assetId)
 * → address cache for External Wallets / Internal Wallets.
 *
 * Background: when a Fireblocks transfer's destination isn't "our own Vault account" but rather a
 * whitelisted External Wallet (a third-party address-book entry) or Internal Wallet (commonly used
 * for cross-workspace/cross-organization-but-still-Fireblocks transfers, where the other
 * workspace's Vault is registered as an "internal wallet"), the webhook payload's source/
 * destination only carries { type, id, name, subType } — no raw on-chain address. This is exactly
 * the root cause of the outbound-automation gap being fixed here (see resolveAddress() in
 * fireblocks-transaction-service.js). Fireblocks has live lookup endpoints for whitelist entries
 * too (GET /v1/external_wallets/{id}/{assetId}, /v1/internal_wallets/{id}/{assetId}), but to still
 * be able to resolve when the live call fails (workspace credentials not configured, endpoint
 * temporarily unavailable, etc.), this maintains a local cache as well, updated via a manual "sync"
 * trigger (same interaction convention as fireblocks-vault-address-service.js — this project has no
 * background job infrastructure).
 */
const dbClient = require('./db-client');
const fbClient = require('./fireblocks-client');

/** 枚举给定类型(External/Internal)的所有白名单钱包 + 资产地址，upsert 进 fireblocks_whitelisted_addresses */
/** Enumerates all whitelisted wallets of the given type (External/Internal) + asset addresses, upserting into fireblocks_whitelisted_addresses */
async function syncWallets(workspaceId, walletType, listFn) {
  const wallets = await listFn(workspaceId);
  let synced = 0;
  const errors = [];

  for (const wallet of wallets || []) {
    for (const asset of wallet.assets || []) {
      if (!asset.address) continue;
      try {
        await dbClient.query(
          `INSERT INTO fireblocks_whitelisted_addresses
             (workspace_id, wallet_type, wallet_id, wallet_name, asset_id, address, tag, synced_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
           ON CONFLICT (COALESCE(workspace_id, ''), wallet_type, wallet_id, asset_id) DO UPDATE SET
             wallet_name = EXCLUDED.wallet_name,
             address     = EXCLUDED.address,
             tag         = EXCLUDED.tag,
             synced_at   = NOW()`,
          [workspaceId || null, walletType, String(wallet.id), wallet.name || null, asset.id, asset.address, asset.tag || null]
        );
        synced++;
      } catch (e) {
        errors.push(`${walletType}=${wallet.id} asset=${asset.id}: ${e.message}`);
      }
    }
  }
  return { synced, walletCount: (wallets || []).length, errors };
}

/** 同步指定 workspace 的 External Wallet + Internal Wallet 白名单地址 */
/** Syncs the External Wallet + Internal Wallet whitelist addresses for the given workspace */
async function syncAddresses(workspaceId) {
  if (!dbClient.isConfigured()) return { success: false, error: '数据库未配置' };
  if (!fbClient.isConfigured(workspaceId)) return { success: false, error: 'Fireblocks API 未配置' };

  const [ext, intl] = await Promise.all([
    syncWallets(workspaceId, 'EXTERNAL_WALLET', fbClient.listExternalWallets),
    syncWallets(workspaceId, 'INTERNAL_WALLET', fbClient.listInternalWallets),
  ]);
  const synced = ext.synced + intl.synced;
  const errors = [...ext.errors, ...intl.errors];

  console.log(`[FB Whitelist Addr] workspace=${workspaceId || 'default'} 同步完成: ${synced} 个地址${errors.length ? `，${errors.length} 个失败` : ''}`);
  return { success: true, synced, walletCount: ext.walletCount + intl.walletCount, errors };
}

/**
 * 按 (workspaceId, walletType, walletId, assetId) 精确查询已缓存的白名单地址——出金自动化的
 * "中间表"兜底路径：当 Fireblocks 实时 API 查询失败(未配置该 Workspace 凭证、接口临时不可用、
 * 目标属于我们无权限访问的对方 Workspace 等)时，由 fireblocks-transaction-service.js 的
 * resolveAddress() 调用此函数回退。
 *
 * Looks up a cached whitelist address by (workspaceId, walletType, walletId, assetId) — the
 * outbound automation's "intermediate table" fallback path: when the live Fireblocks API call
 * fails (no credentials configured for that Workspace, endpoint temporarily unavailable, the
 * target belongs to a counterparty Workspace we have no access to, etc.), resolveAddress() in
 * fireblocks-transaction-service.js falls back to calling this.
 */
async function resolveWallet({ workspaceId, walletType, walletId, assetId }) {
  if (!dbClient.isConfigured() || !walletType || !walletId || !assetId) return null;
  try {
    const result = await dbClient.query(
      `SELECT address, tag, wallet_name FROM fireblocks_whitelisted_addresses
       WHERE wallet_type = $1 AND wallet_id = $2 AND asset_id = $3
         AND (workspace_id = $4 OR ($4 IS NULL AND workspace_id IS NULL))
       LIMIT 1`,
      [walletType, String(walletId), assetId, workspaceId || null]
    );
    if (!result.rows.length) return null;
    const row = result.rows[0];
    return { address: row.address, tag: row.tag, walletName: row.wallet_name };
  } catch (e) {
    console.warn('[FB Whitelist Addr] resolveWallet 查询失败:', e.message);
    return null;
  }
}

/** 列出已缓存的白名单地址，供前端展示（可选按 workspace 过滤） */
/** Lists cached whitelist addresses for frontend display (optionally filtered by workspace) */
async function list(workspaceId) {
  if (!dbClient.isConfigured()) return [];
  try {
    const params = [];
    let where = '';
    if (workspaceId) { params.push(workspaceId); where = 'WHERE workspace_id = $1'; }
    const result = await dbClient.query(
      `SELECT workspace_id, wallet_type, wallet_id, wallet_name, asset_id, address, tag, synced_at
       FROM fireblocks_whitelisted_addresses ${where} ORDER BY synced_at DESC LIMIT 500`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[FB Whitelist Addr] 查询列表失败:', e.message);
    return [];
  }
}

module.exports = { syncAddresses, resolveWallet, list };
