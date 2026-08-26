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

/**
 * 拉取 Fireblocks 支持的全部资产元数据，构建 assetId → 网络/链(nativeAsset) 的查找表，
 * 供 syncAddresses() 在写入每条地址缓存时一并解析网络/链。best-effort：接口调用失败
 * （权限不足、临时不可用等）只 console.warn 并返回空表，不阻断地址本身的同步——
 * network 留空好过整次同步失败。
 * Fetches the full list of Fireblocks-supported assets and builds an assetId -> network/chain
 * (nativeAsset) lookup table, for syncAddresses() to resolve each address's network/chain at
 * write time. Best-effort: on failure (insufficient permissions, temporarily unavailable, etc.)
 * only console.warn and return an empty table, without blocking the address sync itself — a blank
 * network beats failing the whole sync.
 */
async function buildAssetNetworkMap(workspaceId) {
  try {
    const assets = await fbClient.getSupportedAssets(workspaceId);
    return new Map(assets.map(a => [a.id, a.nativeAsset || null]));
  } catch (e) {
    console.warn(`[FB Vault Addr] 获取资产网络元数据失败 (workspace=${workspaceId || 'default'})，本次同步的 network 字段将留空:`, e?.response?.data || e.message);
    return new Map();
  }
}

/** 枚举指定 workspace 的所有 Vault 账户 + 资产地址，upsert 进 fireblocks_vault_addresses */
/** Enumerates all Vault accounts + asset addresses for the given workspace, upserting into fireblocks_vault_addresses */
async function syncAddresses(workspaceId) {
  if (!dbClient.isConfigured()) {
    return { success: false, error: '数据库未配置' };
  }
  if (!fbClient.isConfigured(workspaceId)) {
    return { success: false, error: 'Fireblocks API 未配置' };
  }

  const [accounts, assetNetworkMap] = await Promise.all([
    fbClient.listVaultAccounts(workspaceId),
    buildAssetNetworkMap(workspaceId),
  ]);
  let synced = 0;
  const errors = [];

  for (const account of accounts) {
    for (const asset of account.assets || []) {
      try {
        const address = await fbClient.getVaultAddress(account.id, asset.id, workspaceId);
        if (!address) continue;
        const network = assetNetworkMap.get(asset.id) || null;
        await dbClient.query(
          `INSERT INTO fireblocks_vault_addresses
             (address, asset_id, network, vault_account_id, vault_account_name, workspace_id, synced_at)
           VALUES ($1,$2,$3,$4,$5,$6,NOW())
           ON CONFLICT (address, asset_id, COALESCE(workspace_id, '')) DO UPDATE SET
             network            = EXCLUDED.network,
             vault_account_id   = EXCLUDED.vault_account_id,
             vault_account_name = EXCLUDED.vault_account_name,
             synced_at          = NOW()`,
          [address, asset.id, network, String(account.id), account.name || null, workspaceId || null]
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
 * 处理 `vault_account.asset.added` webhook：Vault 账户新挂载了一个资产（data.accountId/
 * accountName/assetId），把它解析成地址+链信息后 upsert 进本地缓存，是 syncAddresses() 批量
 * 全量同步之外的增量单条更新路径（webhook 驱动，不用等下次手动点"同步"才能看到新资产）。
 *
 * 地址通过既有 fbClient.getVaultAddress() 查（webhook payload 本身不带地址）；链信息通过新增的
 * fbClient.getAssetDetails() 查（GET /v1/assets/{assetId}），取 blockchainId（原样存，供后续按
 * 链 ID 过滤/展示）+ onchain.name/symbol（人类可读的链名称，写入既有 network 列，与
 * syncAddresses() 批量同步路径写入 nativeAsset 的语义一致——都是"这个资产运行在哪条链上"的
 * 可读标识，只是数据来源不同接口）+ assetClass。两次 Fireblocks 调用均 best-effort：查不到
 * 地址直接返回 null（无法写入一条没有地址的记录）；资产详情查询失败只影响链信息留空，不阻断
 * 地址本身的缓存写入。
 *
 * Handles the `vault_account.asset.added` webhook: a Vault account just had a new asset attached
 * (data.accountId/accountName/assetId) — resolves it into an address + chain info and upserts it
 * into the local cache. This is an incremental single-row update path alongside syncAddresses()'s
 * full bulk sync (webhook-driven, so a new asset shows up without waiting for the next manual
 * "sync" click).
 *
 * The address is looked up via the existing fbClient.getVaultAddress() (the webhook payload itself
 * carries no address); chain info is looked up via the new fbClient.getAssetDetails() (GET
 * /v1/assets/{assetId}), taking blockchainId (stored as-is, for later filtering/display by chain
 * ID) + onchain.name/symbol (a human-readable chain name, written into the existing network
 * column — same semantics as syncAddresses()'s bulk path writing nativeAsset there: both are a
 * readable "which chain does this asset run on" label, just sourced from different endpoints) +
 * assetClass. Both Fireblocks calls are best-effort: no address found returns null outright (there's
 * nothing to cache without an address); an asset-detail lookup failure only leaves the chain info
 * blank, without blocking the address itself from being cached.
 */
async function upsertFromAssetAddedEvent({ workspaceId, vaultAccountId, vaultAccountName, assetId }) {
  if (!dbClient.isConfigured() || !fbClient.isConfigured(workspaceId) || !vaultAccountId || !assetId) return null;

  let address = null;
  try {
    address = await fbClient.getVaultAddress(vaultAccountId, assetId, workspaceId);
  } catch (e) {
    // 与 syncAddresses() 批量同步路径一致：单个 vault/asset 组合查询失败（如该资产刚挂载、
    // 地址尚未生成，或 vaultAccountId 在当前解析出的凭证下不存在）不应该让整条 webhook 处理
    // 异常，只跳过这一条、留空返回。
    // Consistent with syncAddresses()'s bulk sync path: a lookup failure for a single vault/asset
    // combo (e.g. the asset was just attached and its address hasn't been generated yet, or the
    // vaultAccountId doesn't exist under the currently resolved credentials) shouldn't blow up the
    // whole webhook handling — just skip this one and return null.
    console.warn(`[FB Vault Addr] vault_account.asset.added: 查询地址失败 vault=${vaultAccountId} asset=${assetId}:`, e?.response?.data || e.message);
    return null;
  }
  if (!address) {
    console.warn(`[FB Vault Addr] vault_account.asset.added: vault=${vaultAccountId} asset=${assetId} 未查到地址，跳过缓存`);
    return null;
  }

  let blockchainId = null;
  let assetClass   = null;
  let network       = null;
  try {
    const details = await fbClient.getAssetDetails(assetId, workspaceId);
    blockchainId = details?.blockchainId || null;
    assetClass   = details?.assetClass || null;
    network       = details?.onchain?.name || details?.onchain?.symbol || null;
  } catch (e) {
    console.warn(`[FB Vault Addr] vault_account.asset.added: 获取资产详情失败 asset=${assetId}，链信息留空:`, e?.response?.data || e.message);
  }

  const upserted = await dbClient.query(
    `INSERT INTO fireblocks_vault_addresses
       (address, asset_id, network, blockchain_id, asset_class, vault_account_id, vault_account_name, workspace_id, synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
     ON CONFLICT (address, asset_id, COALESCE(workspace_id, '')) DO UPDATE SET
       network            = EXCLUDED.network,
       blockchain_id      = EXCLUDED.blockchain_id,
       asset_class        = EXCLUDED.asset_class,
       vault_account_id   = EXCLUDED.vault_account_id,
       vault_account_name = EXCLUDED.vault_account_name,
       synced_at          = NOW()
     RETURNING id`,
    [address, assetId, network, blockchainId, assetClass, String(vaultAccountId), vaultAccountName || null, workspaceId || null]
  );

  console.log(`[FB Vault Addr] vault_account.asset.added 已缓存: vault=${vaultAccountId} asset=${assetId} → ${address} (chain=${network || blockchainId || '未知'})`);
  // id 供调用方（handleVaultAssetAddedWebhook()）在自动绑定成功后回写 bound_external_user_id——
  // 此前一直没有回写，导致"从 Vault 地址缓存选择绑定"面板的「绑定状态」列对 webhook 自动绑定的
  // 地址永远显示"未绑定"，即使 travel_rule_company_client_vaults 里已经有对应的真实绑定记录
  // （2026-08-26 用户反查一条 SOL_TEST 地址时发现）。见 setOwner() 的调用点。
  // id is returned so the caller (handleVaultAssetAddedWebhook()) can write back
  // bound_external_user_id once auto-binding succeeds — this was never done before, so the "bind from
  // Vault address cache" panel's "bound status" column always showed webhook-auto-bound addresses as
  // unbound, even though a real binding already existed in travel_rule_company_client_vaults
  // (found 2026-08-26 while the user was looking into a SOL_TEST address). See the setOwner() call site.
  return { id: upserted.rows[0]?.id, address, assetId, network, blockchainId, assetClass, vaultAccountId: String(vaultAccountId), vaultAccountName: vaultAccountName || null, workspaceId: workspaceId || null };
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

/**
 * 列出已缓存的地址，供前端展示（可选按 workspace 过滤），分页返回。
 * 默认每页 20 条（管理面板列表分页需求）；调用方（如"从缓存选择绑定客户 Payment"的选择器）
 * 可传更大的 pageSize 一次性取完某个 workspace 的全部地址，不强制走分页 UI。
 * Lists cached addresses for frontend display (optionally filtered by workspace), paginated.
 * Defaults to 20 per page (the admin panel's list pagination requirement); callers such as the
 * "bind client payment from cache" picker can pass a larger pageSize to fetch a whole workspace's
 * addresses in one call, without being forced through paginated UI.
 */
async function list({ workspaceId, page = 1, pageSize = 20 } = {}) {
  const safePage     = Math.max(parseInt(page) || 1, 1);
  const safePageSize = Math.min(Math.max(parseInt(pageSize) || 20, 1), 500);
  if (!dbClient.isConfigured()) return { items: [], total: 0, page: safePage, pageSize: safePageSize };
  try {
    const whereParams = [];
    let where = '';
    // workspaceId === '__default__'（前端"默认单 Workspace 凭证"选项发来的哨兵值）代表显式按
    // workspace_id IS NULL 过滤——同步时省略 workspaceId 的地址就是存成 NULL（见 syncAddresses()），
    // 这是它自己的一类，不是"不过滤"；workspaceId 完全省略（undefined/空字符串）才代表不加任何
    // WHERE 条件、返回全部 workspace 的地址（供内部/脚本类调用保留这个能力，前端列表现在不再使用
    // 这个分支，始终会传出上述两种之一）。
    // workspaceId === '__default__' (the sentinel sent by the frontend's "default single-workspace
    // credentials" option) means explicitly filtering by workspace_id IS NULL — addresses synced
    // with no workspaceId are stored as NULL (see syncAddresses()), and that's its own bucket, not
    // "no filter"; workspaceId being entirely omitted (undefined/empty string) is what means no
    // WHERE clause at all, returning addresses across every workspace (kept for internal/scripted
    // callers — the frontend list no longer uses this branch, it always sends one of the two cases
    // above).
    if (workspaceId === '__default__') {
      where = 'WHERE workspace_id IS NULL';
    } else if (workspaceId) {
      whereParams.push(workspaceId);
      where = 'WHERE workspace_id = $1';
    }

    const countResult = await dbClient.query(
      `SELECT COUNT(*) FROM fireblocks_vault_addresses ${where}`, whereParams
    );
    const total = parseInt(countResult.rows[0].count, 10);

    const listParams = [...whereParams, safePageSize, (safePage - 1) * safePageSize];
    const result = await dbClient.query(
      `SELECT id, address, asset_id, network, vault_account_id, vault_account_name, workspace_id,
              bound_external_user_id, synced_at
       FROM fireblocks_vault_addresses ${where}
       ORDER BY synced_at DESC LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );
    return { items: result.rows, total, page: safePage, pageSize: safePageSize };
  } catch (e) {
    console.warn('[FB Vault Addr] 查询列表失败:', e.message);
    return { items: [], total: 0, page: safePage, pageSize: safePageSize };
  }
}

/** 按缓存表自身的主键 id 查询单条地址（"从缓存选择绑定客户 Payment"时按选中的 id 反查详情用） */
/** Looks up a single cached address by the cache table's own primary key id (used to resolve the
 *  selected rows' details when binding a client's payment "from cache") */
async function getById(id) {
  if (!dbClient.isConfigured() || !id) return null;
  try {
    const result = await dbClient.query(
      `SELECT id, address, asset_id, network, vault_account_id, vault_account_name, workspace_id,
              bound_external_user_id, synced_at
       FROM fireblocks_vault_addresses WHERE id = $1`,
      [id]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[FB Vault Addr] getById 查询失败 (id=${id}):`, e.message);
    return null;
  }
}

/**
 * 把一条缓存地址标记为归属某个本公司客户（externalUserId），由"从缓存选择绑定客户 Payment"
 * 流程在成功绑定后调用。只表示"当前归属"，重复调用会直接覆盖成最新值，不保留历史。
 * Marks a cached address as owned by a company client (externalUserId), called by the "bind
 * client payment from cache" flow after a successful bind. Reflects "current owner" only —
 * repeated calls simply overwrite with the latest value, no history kept.
 */
async function setOwner(id, externalUserId) {
  if (!dbClient.isConfigured() || !id) return null;
  try {
    const result = await dbClient.query(
      `UPDATE fireblocks_vault_addresses SET bound_external_user_id = $2 WHERE id = $1
       RETURNING id, address, bound_external_user_id`,
      [id, externalUserId || null]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[FB Vault Addr] setOwner 更新失败 (id=${id}):`, e.message);
    return null;
  }
}

/**
 * 删除某个 workspace 名下缓存的全部 Vault 地址——workspace 凭证被删除后，这份缓存对应的
 * "实时查询未命中时的兜底数据"已经不可能再被刷新（没有凭证就没法再同步），失去意义，
 * 由 fireblocks-routes.js 的 workspace 删除路由在移除凭证后一并调用。
 * best-effort：数据库不可用/查询失败只 console.warn 并返回 0，不阻断 workspace 删除本身。
 *
 * Deletes all cached Vault addresses under a workspace — once the workspace's credentials are
 * deleted, this cache (the "intermediate-table fallback for when the live query misses" data) can
 * never be refreshed again (no credentials, no re-sync possible) and becomes meaningless. Called by
 * the workspace-deletion route in fireblocks-routes.js right after removing the credentials.
 * Best-effort: on DB unavailability/query failure, only console.warn and return 0 — never blocks
 * the workspace deletion itself.
 */
async function deleteByWorkspace(workspaceId) {
  if (!dbClient.isConfigured() || !workspaceId) return 0;
  try {
    const result = await dbClient.query(`DELETE FROM fireblocks_vault_addresses WHERE workspace_id = $1`, [workspaceId]);
    return result.rowCount || 0;
  } catch (e) {
    console.warn(`[FB Vault Addr] deleteByWorkspace 失败 (workspaceId=${workspaceId}):`, e.message);
    return 0;
  }
}

module.exports = {
  syncAddresses, isOurWallet, resolveVaultAddress, list, getById, setOwner, deleteByWorkspace,
  upsertFromAssetAddedEvent,
};
