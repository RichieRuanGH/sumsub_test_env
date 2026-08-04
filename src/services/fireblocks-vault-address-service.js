'use strict';
/**
 * 本方 Fireblocks Vault 地址缓存服务：钱包归属权判断（入金 Travel Rule 预检 Step 3）的依据。
 * Fireblocks 本身没有"给定地址反查所属 Vault"的接口，只能反过来——枚举我方所有 Vault 账户 +
 * 资产，逐一查询地址，缓存进数据库——所以这里维护一份本地缓存，通过手动"同步"触发更新
 * （项目内没有后台定时任务基础设施，与 workspace 管理面板的其他手动操作保持一致的交互方式）。
 *
 * Our own Fireblocks Vault address cache: the basis for wallet-ownership determination (Step 3 of
 * the inbound Travel Rule precheck). Fireblocks has no "given an address, which Vault owns it"
 * endpoint — only the reverse (enumerate our Vault accounts + assets, query each one's address) —
 * so this maintains a local cache, updated via a manual "sync" trigger (this project has no
 * background job infrastructure; this matches the interaction style of the other manual actions in
 * the Workspace management panel).
 */
const dbClient = require('./db-client');
const fbClient = require('./fireblocks-client');

/** 枚举指定 workspace 的所有 Vault 账户 + 资产地址，upsert 进 fireblocks_vault_addresses */
/** Enumerates all Vault accounts + asset addresses for the given workspace, upserting into fireblocks_vault_addresses */
async function syncAddresses(workspaceId) {
  if (!dbClient.isConfigured()) {
    return { success: false, error: '数据库未配置' };
  }
  if (!fbClient.isConfigured(workspaceId)) {
    return { success: false, error: 'Fireblocks API 未配置' };
  }

  const accounts = await fbClient.listVaultAccounts(workspaceId);
  let synced = 0;
  const errors = [];

  for (const account of accounts) {
    for (const asset of account.assets || []) {
      try {
        const address = await fbClient.getVaultAddress(account.id, asset.id, workspaceId);
        if (!address) continue;
        await dbClient.query(
          `INSERT INTO fireblocks_vault_addresses
             (address, asset_id, vault_account_id, vault_account_name, workspace_id, synced_at)
           VALUES ($1,$2,$3,$4,$5,NOW())
           ON CONFLICT (address, asset_id, COALESCE(workspace_id, '')) DO UPDATE SET
             vault_account_id   = EXCLUDED.vault_account_id,
             vault_account_name = EXCLUDED.vault_account_name,
             synced_at          = NOW()`,
          [address, asset.id, String(account.id), account.name || null, workspaceId || null]
        );
        synced++;
      } catch (e) {
        errors.push(`vault=${account.id} asset=${asset.id}: ${e.message}`);
      }
    }
  }

  console.log(`[FB Vault Addr] workspace=${workspaceId || 'default'} 同步完成: ${synced} 个地址${errors.length ? `，${errors.length} 个失败` : ''}`);
  return { success: true, synced, accountCount: accounts.length, errors };
}

/**
 * 判断给定地址是否为我方钱包（钱包归属权判断的核心查询）。
 * 命中返回 { workspaceId, vaultAccountId, vaultAccountName }，未命中返回 null。
 * Determines whether the given address is ours (the core query for wallet-ownership determination).
 * Returns { workspaceId, vaultAccountId, vaultAccountName } on a hit, null otherwise.
 */
async function isOurWallet(address) {
  if (!dbClient.isConfigured() || !address) return null;
  try {
    const result = await dbClient.query(
      `SELECT workspace_id, vault_account_id, vault_account_name
       FROM fireblocks_vault_addresses WHERE address = $1 LIMIT 1`,
      [address]
    );
    if (!result.rows.length) return null;
    const row = result.rows[0];
    return { workspaceId: row.workspace_id, vaultAccountId: row.vault_account_id, vaultAccountName: row.vault_account_name };
  } catch (e) {
    console.warn('[FB Vault Addr] isOurWallet 查询失败:', e.message);
    return null;
  }
}

/**
 * 按 (workspaceId, vaultAccountId, assetId) 精确查询已缓存的 Vault 地址——出金自动化的
 * "中间表"兜底路径：当 Fireblocks 实时 API 查询失败（未配置该 Workspace 凭证、接口临时
 * 不可用等）时，由 fireblocks-transaction-service.js 的 resolveAddress() 调用此函数回退。
 * 与 isOurWallet()（按地址反查）互补：这里是按 Fireblocks 内部 ID 正向查地址。
 *
 * Looks up a cached Vault address by (workspaceId, vaultAccountId, assetId) — the outbound
 * automation's "intermediate table" fallback path: when the live Fireblocks API call fails (no
 * credentials configured for that Workspace, endpoint temporarily unavailable, etc.),
 * resolveAddress() in fireblocks-transaction-service.js falls back to calling this. Complements
 * isOurWallet() (reverse lookup by address) — this is the forward lookup, by Fireblocks-internal ID.
 */
async function resolveVaultAddress({ workspaceId, vaultAccountId, assetId }) {
  if (!dbClient.isConfigured() || !vaultAccountId || !assetId) return null;
  try {
    const result = await dbClient.query(
      `SELECT address, vault_account_name FROM fireblocks_vault_addresses
       WHERE vault_account_id = $1 AND asset_id = $2
         AND (workspace_id = $3 OR ($3 IS NULL AND workspace_id IS NULL))
       LIMIT 1`,
      [String(vaultAccountId), assetId, workspaceId || null]
    );
    if (!result.rows.length) return null;
    return { address: result.rows[0].address, name: result.rows[0].vault_account_name };
  } catch (e) {
    console.warn('[FB Vault Addr] resolveVaultAddress 查询失败:', e.message);
    return null;
  }
}

/** 列出已缓存的地址，供前端展示（可选按 workspace 过滤） */
/** Lists cached addresses for frontend display (optionally filtered by workspace) */
async function list(workspaceId) {
  if (!dbClient.isConfigured()) return [];
  try {
    const params = [];
    let where = '';
    if (workspaceId) { params.push(workspaceId); where = 'WHERE workspace_id = $1'; }
    const result = await dbClient.query(
      `SELECT address, asset_id, vault_account_id, vault_account_name, workspace_id, synced_at
       FROM fireblocks_vault_addresses ${where} ORDER BY synced_at DESC LIMIT 500`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[FB Vault Addr] 查询列表失败:', e.message);
    return [];
  }
}

module.exports = { syncAddresses, isOurWallet, resolveVaultAddress, list };
