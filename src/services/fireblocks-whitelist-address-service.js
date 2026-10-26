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
const config = require('../config');
const counterpartyDirectoryService = require('./counterparty-directory-service');
const counterpartyConfirm = require('./counterparty-confirm-service');
const inboundWhitelist = require('./inbound-whitelist-service');
const sumsubCredentialService = require('./sumsub-credential-service');
const companyClientPersist = require('./company-client-persistence-service');
const requestContext = require('./sumsub-request-context');

/**
 * 拉取 Fireblocks 支持的全部资产元数据，构建 assetId → 网络/链(nativeAsset) 的查找表——
 * 与 fireblocks-vault-address-service.js 的 buildAssetNetworkMap() 逻辑完全一致，这里独立
 * 复制一份而不是跨 service 引用，保持两个缓存服务各自独立、互不依赖（项目里同类小工具函数
 * 一贯的做法，如 company-client-service.js 的 validateNotifyEmail 也是各处独立实现）。
 * best-effort：接口调用失败只 console.warn 并返回空表，不阻断地址本身的同步。
 *
 * Fetches the full list of Fireblocks-supported assets and builds an assetId -> network/chain
 * (nativeAsset) lookup table — identical logic to buildAssetNetworkMap() in
 * fireblocks-vault-address-service.js, duplicated here rather than cross-referenced so the two
 * cache services stay independent of each other (the same convention used elsewhere in this
 * project for small helpers, e.g. validateNotifyEmail in company-client-service.js is also
 * independently implemented per call site). Best-effort: on failure, only console.warn and return
 * an empty table, without blocking the address sync itself.
 */
async function buildAssetNetworkMap(workspaceId) {
  try {
    const assets = await fbClient.getSupportedAssets(workspaceId);
    return new Map(assets.map(a => [a.id, a.nativeAsset || null]));
  } catch (e) {
    console.warn(`[FB Whitelist Addr] 获取资产网络元数据失败 (workspace=${workspaceId || 'default'})，本次同步的 network 字段将留空:`, e?.response?.data || e.message);
    return new Map();
  }
}

/**
 * 枚举给定类型(External/Internal)的所有白名单钱包 + 资产地址，upsert 进
 * fireblocks_whitelisted_addresses，并同步把每一条写入交易对手地址簿
 * (travel_rule_counterparty_directory, source='whitelist')，供"📇 交易对手地址簿"页面直接
 * 复用——运营只需要之后手动editors关联本公司客户即可，不用重复录入身份/钱包信息
 * (用户已确认此联动，2026-08-08，见 counterparty-directory-service.js 的 upsertFromWhitelist() 注释)。
 * 写入地址簿失败只 best-effort 忽略，不影响白名单缓存本身同步成功这个结果。
 *
 * Enumerates all whitelisted wallets of the given type (External/Internal) + asset addresses,
 * upserting into fireblocks_whitelisted_addresses, and also writes each one into the counterparty
 * directory (travel_rule_counterparty_directory, source='whitelist') for the "Counterparty
 * Directory" page to reuse directly — staff only need to manually edit in the linked company
 * client afterward, no need to re-enter identity/wallet info (confirmed with the user, 2026-08-08,
 * see the comment on upsertFromWhitelist() in counterparty-directory-service.js). A directory-write
 * failure is best-effort ignored and doesn't affect the fact that the whitelist cache itself synced
 * successfully.
 */
async function syncWallets(workspaceId, walletType, listFn, assetNetworkMap, env) {
  const wallets = await listFn(workspaceId);
  let synced = 0;
  let flagged = 0; // 这次同步新出现、已在管理页标记的重复条目数 / duplicate entries newly flagged by this run
  const errors = [];
  // Fireblocks 本次报告的完整 (walletId, assetId) 集合——全量同步天然知道"当前真实存在哪些"，
  // 同步完成后据此清理缓存/地址簿里不再存在的旧记录，见下面 pruneStaleEntries() 的头部注释。
  // The complete (walletId, assetId) set Fireblocks reports in this run — a full sync naturally
  // knows "what currently really exists," used after syncing to prune cache/directory rows that no
  // longer exist — see pruneStaleEntries()'s header comment below.
  const seenKeys = new Set();

  for (const wallet of wallets || []) {
    for (const asset of wallet.assets || []) {
      if (!asset.address) continue;
      seenKeys.add(`${String(wallet.id)}::${asset.id}`);
      const network = assetNetworkMap.get(asset.id) || null;
      try {
        await dbClient.query(
          `INSERT INTO fireblocks_whitelisted_addresses
             (workspace_id, wallet_type, wallet_id, wallet_name, asset_id, address, tag, network, synced_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
           ON CONFLICT (COALESCE(workspace_id, ''), wallet_type, wallet_id, asset_id) DO UPDATE SET
             wallet_name = EXCLUDED.wallet_name,
             address     = EXCLUDED.address,
             tag         = EXCLUDED.tag,
             network     = EXCLUDED.network,
             synced_at   = NOW()`,
          [workspaceId || null, walletType, String(wallet.id), wallet.name || null, asset.id, asset.address, asset.tag || null, network]
        );
        synced++;
      } catch (e) {
        errors.push(`${walletType}=${wallet.id} asset=${asset.id}: ${e.message}`);
        continue;
      }

      try {
        const directoryWalletId = `${walletType}:${wallet.id}`;
        // 1) 同一个白名单钱包（wallet_id）+ 同一资产在 Fireblocks 里换了地址：原地把已有行改成新地址，保留运营
        //    已经做过的修改和关联；不这样做的话地址在去重键里，会另建一行、旧行（带着修改）变成孤儿。
        //    与 asset.added webhook 路径（upsertFromWalletAssetAddedEvent）同一个修正。
        // 1) The same whitelist wallet (wallet_id) + asset changed its address in Fireblocks: rewrite the
        //    existing row to the new address in place, keeping the edits and links staff already made;
        //    otherwise, since the address is part of the dedup key, a new row would be created and the old
        //    one (carrying the edits) orphaned. The same fix as the asset.added webhook path.
        const fix = await counterpartyDirectoryService.replaceWhitelistAddress({
          walletId: directoryWalletId, currencyCode: asset.id, newAddress: asset.address,
        });
        if (fix.replaced || fix.deleted) {
          console.warn(`[FB Whitelist Addr] 全量同步: ${directoryWalletId} asset=${asset.id} 地址已变更 [${fix.oldAddresses.join(', ')}] → ${asset.address}，已原地更新地址簿（更新 ${fix.replaced} 行，删除 ${fix.deleted} 行）`);
        }
        const entry = await counterpartyDirectoryService.upsertFromWhitelist({
          walletAddress: asset.address,
          walletName: wallet.name || null,
          currencyCode: asset.id,
          cryptoChain: network,
          fireblocksWorkspaceId: workspaceId || null,
          walletId: directoryWalletId,
          env,
        });
        // 2) 这次同步新建出来的条目，如果同 workspace、同地址、同资产已经有另一条已确认记录：转为「待确认」并
        //    在管理页标出来，等管理员处理。全量同步不发邮件，也不替客户做决定。只看这次「新建」的行
        //    （inserted）——已存在的重复行、人工改过而被跳过的行都不会被重复标记。
        // 2) A row this run newly created, when the same workspace + address + asset already has another
        //    confirmed record: turned Pending and flagged on the management page for an admin. A full sync sends
        //    no email and decides nothing on the client's behalf. Only rows newly "inserted" by this run are
        //    considered — pre-existing duplicate rows and rows skipped because they were manually edited are
        //    never flagged again.
        if (entry?.inserted && entry.status === 'active') {
          const dup = await counterpartyDirectoryService.findDuplicateEntry(entry);
          if (dup) {
            await counterpartyDirectoryService.markConflict(entry.id, dup, 'sync');
            flagged++;
            console.warn(`[FB Whitelist Addr] 全量同步: 新条目 #${entry.id} 与 #${dup.id} 同 workspace 同地址同资产，已转待确认并在管理页标出，等待管理员处理`);
          } else {
            // 没有重复：同一个白名单名称下新建的钱包地址，自动沿用最早一条有通知邮箱的记录的邮箱（不发邮件）
            // No duplicate: a wallet address newly created under the same whitelist name reuses the email of the earliest record that
            // has one (no email is sent)
            const filled = await counterpartyDirectoryService.fillGroupEmail(entry);
            if (filled) inboundWhitelist.triggerAfterActivated(filled, 'group_email');
          }
        }
      } catch (e) {
        console.warn(`[FB Whitelist Addr] 写入地址簿失败 (${walletType}=${wallet.id} asset=${asset.id}):`, e.message);
      }
    }
  }

  const removed = await pruneStaleEntries(workspaceId, walletType, seenKeys);
  return { synced, walletCount: (wallets || []).length, errors, removed, flagged };
}

/**
 * 清理本次全量同步没有再报告的 (walletId, assetId) 组合——这批地址在 Fireblocks 里已经被取消
 * 白名单/钱包被删除了，本地缓存表 fireblocks_whitelisted_addresses 和联动写入的地址簿
 * (travel_rule_counterparty_directory, source='whitelist') 行要跟着一起删，否则会永久留着已经
 * 不存在的旧数据——这正是本次改动前踩过的坑：2026-08-08/08-17 三次调整地址簿去重键
 * (client_id/currency_code/wallet_id)，每次旧代数据都变成孤儿、只增不删，最后堆出 19 条
 * "已录入的对手方" 记录、实际只对应 4 个真实钱包(2026-08-17 手动清理过一次，13 条孤儿)。
 * 只在全量同步(syncWallets，天然拿得到 Fireblocks 该 workspace+类型下的完整当前列表)里做这个
 * 清理；webhook 驱动的单条增量更新(upsertFromWalletAssetAddedEvent)不做——那条路径只知道
 * "新增了一个"，不知道全貌，没有依据判断别的地址是不是也该删，贸然清理反而可能误删还有效的记录。
 *
 * Prunes any (walletId, assetId) combination not reported by this full sync run — these addresses
 * are no longer whitelisted in Fireblocks (de-whitelisted / wallet deleted), so both the local cache
 * table (fireblocks_whitelisted_addresses) and the linked directory
 * (travel_rule_counterparty_directory, source='whitelist') rows need to follow suit; otherwise stale
 * data accumulates forever — exactly the trap hit before this change: three separate widenings of
 * the directory's dedup key (client_id/currency_code/wallet_id) on 2026-08-08/08-17 each turned the
 * previous generation of rows into permanent orphans with nothing ever deleting them, eventually
 * inflating "Entered Counterparties" to 19 rows for what was really only 4 distinct wallets (manually
 * cleaned up once on 2026-08-17, 13 orphaned rows). Only done inside the full sync (syncWallets,
 * which naturally has Fireblocks's complete current list for this workspace+type) — the
 * webhook-driven single-entry update (upsertFromWalletAssetAddedEvent) does not do this, since that
 * path only knows "one was added," with no basis for judging whether anything else should be
 * removed — pruning there could wrongly delete still-valid records.
 */
async function pruneStaleEntries(workspaceId, walletType, seenKeys) {
  if (!dbClient.isConfigured()) return 0;
  try {
    const clientId = requestContext.getCurrentClientId();
    const cached = await dbClient.query(
      `SELECT wallet_id, asset_id FROM fireblocks_whitelisted_addresses
        WHERE (workspace_id = $1 OR ($1::VARCHAR IS NULL AND workspace_id IS NULL)) AND wallet_type = $2`,
      [workspaceId || null, walletType]
    );
    const stale = cached.rows.filter((row) => !seenKeys.has(`${row.wallet_id}::${row.asset_id}`));
    if (!stale.length) return 0;

    for (const row of stale) {
      await dbClient.query(
        `DELETE FROM fireblocks_whitelisted_addresses
          WHERE (workspace_id = $1 OR ($1::VARCHAR IS NULL AND workspace_id IS NULL))
            AND wallet_type = $2 AND wallet_id = $3 AND asset_id = $4`,
        [workspaceId || null, walletType, row.wallet_id, row.asset_id]
      );
      await dbClient.query(
        `DELETE FROM travel_rule_counterparty_directory
          WHERE source = 'whitelist' AND wallet_id = $1 AND currency_code = $2
            AND ($3::VARCHAR IS NULL OR client_id = $3 OR client_id IS NULL)`,
        [`${walletType}:${row.wallet_id}`, row.asset_id, clientId || null]
      );
    }
    console.log(`[FB Whitelist Addr] workspace=${workspaceId || 'default'} type=${walletType} 清理了 ${stale.length} 条已不在白名单中的旧记录(缓存 + 地址簿)`);
    return stale.length;
  } catch (e) {
    console.warn(`[FB Whitelist Addr] 清理过期白名单记录失败 (workspace=${workspaceId || 'default'}, type=${walletType}):`, e.message);
    return 0;
  }
}

/** 同步指定 workspace 的 External Wallet + Internal Wallet 白名单地址 */
/** Syncs the External Wallet + Internal Wallet whitelist addresses for the given workspace */
async function syncAddresses(workspaceId) {
  if (!dbClient.isConfigured()) return { success: false, error: '数据库未配置' };
  if (!fbClient.isConfigured(workspaceId)) return { success: false, error: 'Fireblocks API 未配置' };

  // 地址簿条目的 env 取该 workspace 绑定的 Sumsub 凭证的 env（与真实 webhook 自动化路径的凭证
  // 解析方式一致，见 fireblocks-routes.js 真实 webhook 处理器）；未绑定则退回系统默认 env——
  // Fireblocks workspace 本身不是 sandbox/production 概念，这个字段纯粹是为了让写入的地址簿
  // 条目和其它数据保持在同一个 env 分类下，不影响缓存本身的同步逻辑。
  // The directory entries' env is taken from this workspace's bound Sumsub credential's env (same
  // resolution as the real webhook automation path, see the real webhook handler in
  // fireblocks-routes.js); falls back to the system default env when unbound — a Fireblocks
  // workspace itself isn't inherently a sandbox/production concept, this field purely keeps the
  // written directory entries filed under the same env classification as other data; it doesn't
  // affect the cache sync logic itself.
  let env = config.sumsub.defaultEnv;
  let clientId = null;
  try {
    const boundCred = await sumsubCredentialService.resolveForWorkspace(workspaceId);
    if (boundCred) { env = boundCred.env; clientId = boundCred.clientId; }
  } catch (e) {
    console.warn(`[FB Whitelist Addr] 解析 workspace 绑定凭证失败，地址簿条目将使用默认 env:`, e.message);
  }

  const assetNetworkMap = await buildAssetNetworkMap(workspaceId);
  // 用 runWithClientId 包一层（clientId 命中时）——不是为了发 Sumsub 请求，而是让
  // syncWallets() 内部调用的 counterpartyDirectoryService.upsertFromWhitelist() 能读到
  // requestContext.getCurrentClientId()，把同步写入的地址簿条目打上租户标签，供
  // findEntryByWallet() 做租户隔离匹配（见 counterparty-directory-service.js 2026-08-08 的改动）。
  // Wraps in runWithClientId (when a clientId resolves) — not to make a Sumsub request, but so the
  // counterpartyDirectoryService.upsertFromWhitelist() call inside syncWallets() can read
  // requestContext.getCurrentClientId() and tag the synced directory entries with their tenant, for
  // findEntryByWallet() to use in tenant-isolated matching (see the 2026-08-08 change in
  // counterparty-directory-service.js).
  const runSync = () => Promise.all([
    syncWallets(workspaceId, 'EXTERNAL_WALLET', fbClient.listExternalWallets, assetNetworkMap, env),
    syncWallets(workspaceId, 'INTERNAL_WALLET', fbClient.listInternalWallets, assetNetworkMap, env),
  ]);
  const [ext, intl] = clientId ? await requestContext.runWithClientId(clientId, runSync) : await runSync();
  const synced = ext.synced + intl.synced;
  const errors = [...ext.errors, ...intl.errors];
  const removed = (ext.removed || 0) + (intl.removed || 0);
  const flagged = (ext.flagged || 0) + (intl.flagged || 0);

  console.log(`[FB Whitelist Addr] workspace=${workspaceId || 'default'} 同步完成: ${synced} 个地址${removed ? `，清理 ${removed} 条过期记录` : ''}${flagged ? `，${flagged} 条重复记录已在管理页标出` : ''}${errors.length ? `，${errors.length} 个失败` : ''}`);
  return { success: true, synced, walletCount: ext.walletCount + intl.walletCount, errors, removed, flagged };
}

/**
 * 处理 `internal_wallet.asset.added` / `external_wallet.asset.added` webhook：白名单钱包新挂载
 * 了一个资产。与 vault_account.asset.added（见 fireblocks-vault-address-service.js 的
 * upsertFromAssetAddedEvent()）不同，这两个事件本身就带 address/tag，不需要再调用 Fireblocks
 * 地址查询接口；链信息同样通过 fbClient.getAssetDetails()（GET /v1/assets/{assetId}）查
 * blockchainId/onchain.name/symbol/assetClass，best-effort——查询失败只影响链信息留空，不阻断
 * 地址本身的缓存写入（webhook payload 已经提供了 address，不存在"查不到地址"的失败模式）。
 *
 * 写入 fireblocks_whitelisted_addresses 后，同步调用既有 counterpartyDirectoryService.upsertFromWhitelist()
 * 写入/更新交易对手地址簿（source='whitelist'）——与 syncWallets() 批量同步路径完全一致的联动，
 * 只是这里是 webhook 驱动的单条增量更新。返回值带上 upsertFromWhitelist() 回传的地址簿行
 * （now returns the row，见该函数改动），供 handleWalletAssetAddedWebhook() 判断绑定状态用，
 * 不需要再多查一次。
 *
 * Handles the `internal_wallet.asset.added` / `external_wallet.asset.added` webhooks: a
 * whitelisted wallet just had a new asset attached. Unlike vault_account.asset.added (see
 * upsertFromAssetAddedEvent() in fireblocks-vault-address-service.js), these events already carry
 * address/tag, so no Fireblocks address-lookup call is needed; chain info is still looked up via
 * fbClient.getAssetDetails() (GET /v1/assets/{assetId}) for blockchainId/onchain.name/symbol/
 * assetClass, best-effort — a lookup failure only leaves the chain info blank, without blocking the
 * address itself from being cached (the webhook payload already supplies the address, so there's no
 * "address not found" failure mode here).
 *
 * After writing to fireblocks_whitelisted_addresses, also calls the existing
 * counterpartyDirectoryService.upsertFromWhitelist() to write/update the counterparty directory
 * (source='whitelist') — the exact same linkage as the bulk syncWallets() path, just driven by a
 * single webhook increment instead. The return value carries the directory row returned by
 * upsertFromWhitelist() (now returns the row, see that function's change) so
 * handleWalletAssetAddedWebhook() can check the binding state without a second query.
 */
async function upsertFromWalletAssetAddedEvent({ workspaceId, walletType, walletId, walletName, assetId, address, tag, env }) {
  if (!dbClient.isConfigured() || !walletType || !walletId || !assetId || !address) return null;

  let blockchainId = null;
  let assetClass   = null;
  let network       = null;
  try {
    const details = await fbClient.getAssetDetails(assetId, workspaceId);
    blockchainId = details?.blockchainId || null;
    assetClass   = details?.assetClass || null;
    network       = details?.onchain?.name || details?.onchain?.symbol || null;
  } catch (e) {
    console.warn(`[FB Whitelist Addr] ${walletType}.asset.added: 获取资产详情失败 asset=${assetId}，链信息留空:`, e?.response?.data || e.message);
  }

  // 补救：同一 (钱包, 资产) 在缓存里已有记录、且地址和这次事件不同——说明之前的 removed 事件没有被
  // 处理（或根本没收到）就又加了新地址。缓存下面的 ON CONFLICT 本来就会把地址更新成新的；这里先
  // 记下旧地址，供下面同步修正地址簿（把旧地址的行更新成新地址，而不是留下孤儿），并打警告日志。
  // 这只是兜底——正常路径是 removed 事件先清掉旧记录（见 handleWalletAssetRemovedWebhook()）。
  // Remediation: the cache already has a record for this same (wallet, asset) with a different
  // address from this event — meaning an earlier removed event was never processed (or never
  // arrived) before a new address was added. The ON CONFLICT below already updates the cache to the
  // new address; this first notes the old one so the directory below can be corrected too (rewriting
  // the old address's row to the new address instead of leaving an orphan), and logs a warning. A
  // safety net only — the normal path is the removed event clearing the old record first (see
  // handleWalletAssetRemovedWebhook()).
  let previousAddress = null;
  try {
    const prev = await dbClient.query(
      `SELECT address FROM fireblocks_whitelisted_addresses
        WHERE wallet_type = $1 AND wallet_id = $2 AND asset_id = $3
          AND (workspace_id = $4 OR ($4::VARCHAR IS NULL AND workspace_id IS NULL))
        LIMIT 1`,
      [walletType, String(walletId), assetId, workspaceId || null]
    );
    previousAddress = prev.rows[0]?.address || null;
  } catch (e) {
    console.warn(`[FB Whitelist Addr] ${walletType}.asset.added: 查询已有缓存记录失败 wallet=${walletId} asset=${assetId}:`, e.message);
  }
  if (previousAddress && previousAddress !== address) {
    console.warn(`[FB Whitelist Addr] ${walletType}.asset.added: wallet=${walletId} asset=${assetId} 已有不同地址 ${previousAddress}，将更新为 ${address}（对应的 removed 事件可能未处理）`);
  }

  try {
    await dbClient.query(
      `INSERT INTO fireblocks_whitelisted_addresses
         (workspace_id, wallet_type, wallet_id, wallet_name, asset_id, address, tag, network, blockchain_id, asset_class, synced_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
       ON CONFLICT (COALESCE(workspace_id, ''), wallet_type, wallet_id, asset_id) DO UPDATE SET
         wallet_name   = EXCLUDED.wallet_name,
         address       = EXCLUDED.address,
         tag           = EXCLUDED.tag,
         network       = EXCLUDED.network,
         blockchain_id = EXCLUDED.blockchain_id,
         asset_class   = EXCLUDED.asset_class,
         synced_at     = NOW()`,
      [workspaceId || null, walletType, String(walletId), walletName || null, assetId, address, tag || null, network, blockchainId, assetClass]
    );
  } catch (e) {
    console.warn(`[FB Whitelist Addr] ${walletType}.asset.added: 缓存写入失败 wallet=${walletId} asset=${assetId}:`, e.message);
    return null;
  }

  // 地址簿侧的补救同样不依赖缓存里是否有旧记录——地址簿可能有缓存里已经没有的孤儿行
  // The directory-side remediation doesn't depend on the cache having an old record either — the
  // directory can hold orphan rows the cache no longer has
  try {
    const fix = await counterpartyDirectoryService.replaceWhitelistAddress({
      walletId: `${walletType}:${walletId}`, currencyCode: assetId, newAddress: address,
    });
    if (fix.replaced || fix.deleted) {
      console.warn(`[FB Whitelist Addr] ${walletType}.asset.added: 地址簿已修正 wallet=${walletId} asset=${assetId} 旧地址=[${fix.oldAddresses.join(', ')}] → ${address}（更新 ${fix.replaced} 行，删除 ${fix.deleted} 行）`);
    }
  } catch (e) {
    console.warn(`[FB Whitelist Addr] ${walletType}.asset.added: 地址簿旧地址修正失败 (wallet=${walletId} asset=${assetId}):`, e.message);
  }

  let directoryEntry = null;
  try {
    directoryEntry = await counterpartyDirectoryService.upsertFromWhitelist({
      walletAddress: address,
      walletName: walletName || null,
      currencyCode: assetId,
      cryptoChain: network,
      fireblocksWorkspaceId: workspaceId || null,
      walletId: `${walletType}:${walletId}`,
      env,
    });
  } catch (e) {
    console.warn(`[FB Whitelist Addr] ${walletType}.asset.added: 写入地址簿失败 (wallet=${walletId} asset=${assetId}):`, e.message);
  }

  console.log(`[FB Whitelist Addr] ${walletType}.asset.added 已缓存: wallet=${walletId} asset=${assetId} → ${address} (chain=${network || blockchainId || '未知'})`);
  return {
    address, tag: tag || null, network, blockchainId, assetClass,
    walletType, walletId: String(walletId), walletName: walletName || null,
    workspaceId: workspaceId || null, directoryEntry,
  };
}

/**
 * 确认邮件发给哪位本公司客户（纯函数）：只在「这个事件所属 workspace 绑定的客户」里选。
 *   1. 处理结果里的客户（自动关联 / 已绑定）若属于该 workspace，用它；
 *   2. 否则该 workspace 恰好只绑定一位客户，用那一位；
 *   3. 否则用条目自己已关联的客户（运营手工选的）；
 *   4. 都没有则 null（邮件只发给完成通知邮箱并提示人工转发）。
 * 这样同一地址出现在另一个 workspace 时，不会把链接发给第一个 workspace 的客户。
 * Which company client the confirmation email goes to (pure): chosen only among "the clients bound to the
 * workspace this event belongs to". 1. The client in the handling result (auto-link / already bound) if it
 * belongs to that workspace; 2. else the single client bound to that workspace; 3. else the client the entry
 * itself is linked to (chosen by staff); 4. else null (the email goes to the completion mailbox only, asking
 * for a manual forward). So when the same address shows up in another workspace, the link is never sent to
 * the first workspace's client.
 */
function pickConfirmClientId({ candidates = [], resultClientId = null, entryClientId = null } = {}) {
  const ids = candidates.map(c => c.id);
  if (resultClientId && ids.includes(resultClientId)) return resultClientId;
  if (ids.length === 1) return ids[0];
  return entryClientId || null;
}

/**
 * 编排 `internal_wallet.asset.added` / `external_wallet.asset.added` webhook 的完整处理流程
 * （用户需求的四步）：
 *   1. upsertFromWalletAssetAddedEvent() 解析链信息 + 写入白名单缓存 + 联动写入交易对手地址簿
 *   2. 检查这个钱包地址在"已录入对手"（travel_rule_counterparty_directory，跨全部 source，
 *      manual 优先）里是否已经有关联的本公司客户（company_client_id 非空）——不局限于刚
 *      upsert 的这条 source='whitelist' 行，因为运营可能早就手动录入过同一钱包并已完成关联
 *      （见 counterpartyDirectoryService.findEntryByWallet() 的 manual 优先排序）
 *   3. 已关联：到此为止，不重复处理
 *   4. 未关联：查这个 workspace 绑定的未禁用本公司客户数（companyClientPersist.listClientsByWorkspace）——
 *      恰好 1 个 → 直接执行关联（updateEntry 写 company_client_id），与 vault_account.asset.added
 *      的自动绑定不同，这里不涉及 Sumsub Payment 关联（交易对手地址簿本身不对接 Sumsub API），
 *      纯本地表更新；0 个或 ≥2 个 → 跳过，留给运营在"📋 已录入的对手方"列表手动关联
 *      （用户明确要求：绑定不止一个客户时不自动关联）
 *
 * env 参数自行解析（与 syncAddresses() 同一套逻辑：按 workspace 绑定的 Sumsub 凭证取 env，
 * 未绑定则用系统默认 env），不要求调用方（fireblocks-routes.js）传入——这条链路全程不调用
 * 任何 Sumsub API，不需要 requestContext.runWithClientId 包裹，env 只是用来给写入的本地记录
 * 打上 sandbox/production 分类标签。
 *
 * Orchestrates the full `internal_wallet.asset.added` / `external_wallet.asset.added` webhook
 * handling flow (the requested four steps):
 *   1. upsertFromWalletAssetAddedEvent() resolves chain info + writes the whitelist cache + writes
 *      through to the counterparty directory
 *   2. Checks whether this wallet address already has a linked company client
 *      (company_client_id set) anywhere in the "entered counterparties" directory
 *      (travel_rule_counterparty_directory, across all sources, manual-first) — not limited to the
 *      just-upserted source='whitelist' row, since staff may have already manually entered this
 *      same wallet and linked it (see the manual-first ordering in
 *      counterpartyDirectoryService.findEntryByWallet())
 *   3. Already linked: stop here, don't reprocess
 *   4. Not linked: checks how many non-disabled company clients this workspace is bound to
 *      (companyClientPersist.listClientsByWorkspace) — exactly 1 -> perform the link directly
 *      (updateEntry writes company_client_id); unlike vault_account.asset.added's auto-bind, this
 *      involves no Sumsub Payment call (the counterparty directory itself doesn't talk to the
 *      Sumsub API), a pure local-table update; 0 or >=2 -> skipped, left for staff to manually link
 *      in the "Entered Counterparties" list (per explicit user requirement: don't auto-link when
 *      more than one client is bound)
 *
 * The env is resolved internally (same logic as syncAddresses(): looked up from the workspace's
 * bound Sumsub credential, falling back to the system default when unbound) rather than requiring
 * the caller (fireblocks-routes.js) to pass it in — this entire flow never calls any Sumsub API, so
 * it needs no requestContext.runWithClientId wrapping; env here purely tags the written local
 * records with a sandbox/production classification.
 */
async function handleWalletAssetAddedWebhook(eventType, data, workspaceId) {
  const walletType = eventType === 'internal_wallet.asset.added' ? 'INTERNAL_WALLET' : 'EXTERNAL_WALLET';
  const { walletId, walletName, assetId, address, tag, activationTime } = data || {};
  if (!walletId || !assetId || !address) {
    return { action: 'skipped', reason: 'missing_walletId_assetId_or_address' };
  }

  let env = config.sumsub.defaultEnv;
  let credClientId = null;
  try {
    const boundCred = await sumsubCredentialService.resolveForWorkspace(workspaceId);
    if (boundCred) { env = boundCred.env; credClientId = boundCred.clientId; }
  } catch (e) {
    console.warn(`[FB Whitelist Addr] 解析 workspace 绑定凭证失败，本次事件将使用默认 env:`, e.message);
  }

  // 同上：runWithClientId 包一层不是为了发 Sumsub 请求，而是让下面写入/查询地址簿的两处调用
  // （upsertFromWalletAssetAddedEvent() → upsertFromWhitelist()、findEntryByWallet()）能读到当前
  // 租户 clientId，写入时打标签、查询时按租户过滤——两者必须在同一个 runWithClientId 范围内，
  // 否则写入打了租户标签、但查询时读不到同一个 clientId，租户隔离就形同虚设。
  // Same as above: the runWithClientId wrapping isn't for a Sumsub request, it's so the two
  // directory calls below (upsertFromWalletAssetAddedEvent() -> upsertFromWhitelist(),
  // findEntryByWallet()) can both read the current tenant's clientId — write-time tagging and
  // read-time filtering both need to happen inside the same runWithClientId scope, otherwise the
  // write gets tagged but the read can't see the same clientId, defeating the tenant isolation.
  const decide = async () => {
    const cached = await upsertFromWalletAssetAddedEvent({
      workspaceId, walletType, walletId, walletName, assetId, address, tag, activationTime, env,
    });
    if (!cached) {
      return { action: 'skipped', reason: 'cache_write_failed', walletType, walletId, assetId };
    }

    // 故意不传 currencyCode——这里要问的是"这个地址，不管哪个资产，是不是已经绑定过本公司客户"，
    // 不是"这个资产对应的那一条记录绑了没有"。同一地址现在可能因为分资产同步而拆成多条地址簿行
    // （见 counterparty-directory-service.js 2026-08-17 的资产级去重调整），findEntryByWallet()
    // 不传 currencyCode 时会用 `company_client_id IS NOT NULL` 这条 ORDER BY 规则把已绑定的行
    // 排到前面，确保换一个资产同步同一地址时不会漏判已有绑定、重复触发下面的自动关联判定。
    // Deliberately omits currencyCode — the question here is "is this address, regardless of
    // asset, already bound to a company client," not "is the row for this specific asset bound."
    // The same address can now be split across multiple directory rows by asset (see the
    // 2026-08-17 asset-level dedup change in counterparty-directory-service.js);
    // findEntryByWallet() without currencyCode falls back to its `company_client_id IS NOT NULL`
    // ORDER BY rule to surface an already-bound row first, so syncing the same address under a
    // different asset never misses an existing binding and re-triggers the auto-link decision below.
    const directoryEntry = await counterpartyDirectoryService.findEntryByWallet(address, env);
    if (directoryEntry?.company_client_id) {
      return { action: 'already_bound', clientId: directoryEntry.company_client_id, cached };
    }

    const candidates = await companyClientPersist.listClientsByWorkspace(workspaceId);
    if (candidates.length !== 1) {
      return {
        action: 'skipped',
        reason: candidates.length === 0 ? 'no_client_for_workspace' : 'multiple_clients_for_workspace',
        candidateClientIds: candidates.map(c => c.id),
        cached,
      };
    }

    const targetEntryId = directoryEntry?.id || cached.directoryEntry?.id;
    if (!targetEntryId) {
      return { action: 'skipped', reason: 'no_directory_entry', cached };
    }

    const client  = candidates[0];
    const updated = await counterpartyDirectoryService.updateEntry(targetEntryId, { companyClientId: client.id });
    return { action: 'auto_bound', clientId: client.id, directoryEntryId: targetEntryId, updated, cached };
  };

  // asset.added 处理完（含自动关联）之后：
  //  1. 冲突检测：同一 workspace 里已有「同地址 + 同资产」的已确认记录（不比较身份，一律算）→ 新记录转为「待确认」
  //     （不参与匹配，旧记录继续生效），并给本公司客户发冲突确认邮件，由客户在确认页选择「使用最新信息」（新记录生效、旧记录舍弃）
  //     还是「保留现有信息」（旧记录继续、新记录舍弃）。不同 workspace、不同资产都不算冲突。
  //  2. 无冲突：若这个地址还没有任何带 client notify email 的条目，就给本公司客户发普通确认提醒。
  // 确认邮件的收件客户一律按「这个事件所属 workspace」解析（pickConfirmClientId），不沿用地址簿里别的
  // workspace 的记录所关联的客户。requestConfirmation 幂等、绝不抛出。与 decide() 在同一个 runWithClientId
  // 范围内，保证租户过滤一致。
  // After asset.added (incl. auto-link) is handled:
  //  1. Conflict detection: the same workspace already holds a confirmed record for "same address + same asset"
  //     (identity is not compared — any such record counts) -> the new record becomes Pending (takes no part in matching, the
  //     old record stays in force) and the company client gets a conflict confirmation email, choosing on the
  //     confirm page between "use the latest information" (the new record takes effect, the old one is retired) and "keep the existing information".
  //     A different workspace or a different asset is not a conflict.
  //  2. No conflict: if this address has no entry with a client notify email yet, send the company client the
  //     normal confirmation reminder.
  // The recipient client of the confirmation email is always resolved from "the workspace this event belongs
  // to" (pickConfirmClientId), never reusing the client linked on a record from another workspace.
  // requestConfirmation is idempotent and never throws. Runs inside the same runWithClientId scope as
  // decide(), so tenant filtering stays consistent.
  const run = async () => {
    const result = await decide();
    try {
      const entry = result?.cached?.directoryEntry;
      // 只处理这次新建 / 仍是「已确认」的条目：已经是待确认（冲突待决）或 superseded（已决）的重复投递不再重做
      // Only entries that are new / still Confirmed: a redelivery for one already Pending (conflict awaiting a
      // decision) or superseded (decided) is not redone
      if (entry && entry.status === 'active') {
        const candidates = await companyClientPersist.listClientsByWorkspace(workspaceId);
        const clientId = pickConfirmClientId({ candidates, resultClientId: result.clientId, entryClientId: entry.company_client_id });
        // 入金陌生发送方：同槽位的待确认入金条目并入这条新白名单条目（它们不是「已确认」，不会被冲突检测看到）
        // Unknown inbound sender: the pending inbound entry of the same slot is merged into this new whitelist entry
        // (it isn't "confirmed", so conflict detection would not see it)
        await inboundWhitelist.mergePendingIntoWhitelist(entry);
        const conflict = await counterpartyDirectoryService.findDuplicateEntry(entry);
        if (conflict) {
          const marked = await counterpartyDirectoryService.markConflict(entry.id, conflict);
          console.log(`[FB Whitelist Addr] 同 workspace 同地址同资产已被绑定过 (newEntryId=${entry.id}, oldEntryId=${conflict.id})，新条目转待确认并发送冲突确认邮件`);
          await counterpartyConfirm.requestConfirmation({ ...(marked || entry), company_client_id: clientId || conflict.company_client_id || null }, 'whitelist_conflict');
        } else if (!entry.client_notify_email) {
          // 同一个白名单名称（同 workspace）下，新建的钱包地址自动沿用「最早一条填了通知邮箱的记录」的邮箱——一个 Fireblocks
          // 白名单钱包下挂着多个资产地址，它们是同一个对手方，不必每个资产都让客户再确认一遍邮箱。填上了就不再发提醒；
          // 同名下没有任何邮箱可沿用时，才给本公司客户发普通确认提醒。（取代了之前「同地址已有邮箱就不提醒」的规则）
          // Under the same whitelist name (same workspace), a newly created wallet address reuses the email of "the earliest
          // record with a notification email" — a Fireblocks whitelist wallet carries several asset addresses that belong to
          // the same counterparty, so the client need not re-confirm the email for every asset. When it is filled in, no
          // reminder goes out; only when nothing under the same name has an email does the company client get the normal
          // confirmation reminder. (Replaces the earlier "an address that already has an email is not reminded" rule.)
          // 填上了：不发确认提醒，改发一封告知邮件（没有确认链接）给本公司客户 + 抄送完成通知邮箱，告诉客户新增了这条白名单、
          // 客户信息和通知邮箱是沿用的，有修改请登录 Counterparty Management 页面更改（用户 2026-10-22 要求）
          // Filled in: no confirmation reminder; an informational email (no confirmation link) goes to the company client with a
          // copy to the completion mailbox, saying the whitelist entry was added, that its customer details and notification email
          // were carried over, and that changes go through the Counterparty Management page (user requirement, 2026-10-22)
          const filled = await counterpartyDirectoryService.fillGroupEmail(entry);
          if (filled) {
            await counterpartyConfirm.notifyAutoFilled(filled, clientId);
            inboundWhitelist.triggerAfterActivated(filled, 'group_email');
          } else {
            await counterpartyConfirm.requestConfirmation({ ...entry, company_client_id: clientId }, 'whitelist_added');
          }
        }
      }
    } catch (e) {
      console.warn('[FB Whitelist Addr] 触发对手方确认提醒失败（不影响 asset.added 处理）:', e.message);
    }
    return result;
  };

  return credClientId ? requestContext.runWithClientId(credClientId, run) : run();
}

/**
 * 处理 `internal_wallet.asset.removed` / `external_wallet.asset.removed` webhook：白名单钱包的某个
 * 资产地址被移除。实测载荷（2026-10-12 external_wallet.asset.removed）：
 *   { assetId, walletId, walletName, address, activationTime }   // address 是被移除的那个地址
 * 清理两处：缓存表 fireblocks_whitelisted_addresses 和联动写入的地址簿（source='whitelist'）。
 *
 * 只删除"地址与事件一致"的记录：缓存里同一 (钱包, 资产) 的地址如果已经是别的（比如乱序投递时新地址的
 * added 先到了），就不动它——这样 removed 永远不会误删已经换上的新地址，也不影响之后同一 (钱包, 资产)
 * 再次 added。载荷缺 address 时退回按 (钱包, 资产) 整体删除。
 * 不调用任何 Sumsub / Fireblocks API，纯本地表操作，与 asset.added 一样不需要凭证解析，只需要租户
 * clientId 上下文让地址簿删除遵循与写入一致的租户条件。
 *
 * Handles the `internal_wallet.asset.removed` / `external_wallet.asset.removed` webhooks: an asset
 * address was removed from a whitelisted wallet. Observed payload (2026-10-12
 * external_wallet.asset.removed): { assetId, walletId, walletName, address, activationTime }, where
 * address is the one being removed. Cleans up both the cache table fireblocks_whitelisted_addresses
 * and the linked directory rows (source='whitelist').
 *
 * Only records whose address matches the event are deleted: if the cache's address for the same
 * (wallet, asset) is already a different one (e.g. a newer address's added event arrived first under
 * out-of-order delivery), it is left alone — so removed never deletes a newer address that has
 * already replaced it, and a later added for the same (wallet, asset) is unaffected. When the payload
 * has no address, falls back to deleting by (wallet, asset) as a whole. Makes no Sumsub/Fireblocks
 * API call, pure local-table operations; like asset.added it needs no credential resolution beyond
 * the tenant clientId context, so the directory delete follows the same tenant condition as the write.
 */
async function handleWalletAssetRemovedWebhook(eventType, data, workspaceId) {
  const walletType = eventType === 'internal_wallet.asset.removed' ? 'INTERNAL_WALLET' : 'EXTERNAL_WALLET';
  const { walletId, assetId, address } = data || {};
  if (!walletId || !assetId) {
    return { action: 'skipped', reason: 'missing_walletId_or_assetId' };
  }
  if (!dbClient.isConfigured()) {
    return { action: 'skipped', reason: 'db_not_configured', walletType, walletId, assetId };
  }

  let credClientId = null;
  try {
    const boundCred = await sumsubCredentialService.resolveForWorkspace(workspaceId);
    if (boundCred) credClientId = boundCred.clientId;
  } catch (e) {
    console.warn(`[FB Whitelist Addr] 解析 workspace 绑定凭证失败，removed 事件将不带租户上下文:`, e.message);
  }

  const run = async () => {
    let cacheDeleted = 0;
    try {
      const result = await dbClient.query(
        `DELETE FROM fireblocks_whitelisted_addresses
          WHERE wallet_type = $1 AND wallet_id = $2 AND asset_id = $3
            AND (workspace_id = $4 OR ($4::VARCHAR IS NULL AND workspace_id IS NULL))
            AND ($5::VARCHAR IS NULL OR address = $5)`,
        [walletType, String(walletId), assetId, workspaceId || null, address || null]
      );
      cacheDeleted = result.rowCount || 0;
    } catch (e) {
      console.warn(`[FB Whitelist Addr] ${walletType}.asset.removed: 缓存删除失败 wallet=${walletId} asset=${assetId}:`, e.message);
      return { action: 'error', reason: 'cache_delete_failed', error: e.message, walletType, walletId, assetId };
    }

    let directoryDeleted = 0;
    try {
      directoryDeleted = await counterpartyDirectoryService.deleteWhitelistEntries({
        walletId: `${walletType}:${walletId}`, currencyCode: assetId, walletAddress: address || null,
      });
    } catch (e) {
      console.warn(`[FB Whitelist Addr] ${walletType}.asset.removed: 地址簿删除失败 wallet=${walletId} asset=${assetId}:`, e.message);
    }

    console.log(`[FB Whitelist Addr] ${walletType}.asset.removed 已清理: wallet=${walletId} asset=${assetId} address=${address || '(未提供)'}（缓存 ${cacheDeleted} 行，地址簿 ${directoryDeleted} 行）`);
    return { action: 'removed', walletType, walletId: String(walletId), assetId, address: address || null, cacheDeleted, directoryDeleted };
  };

  return credClientId ? requestContext.runWithClientId(credClientId, run) : run();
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

/**
 * 列出已缓存的白名单地址，供前端展示，支持分页（与 fireblocks-vault-address-service.js 的
 * list() 分页模式一致，默认每页 10 条——与 Vault 地址缓存的默认 20 条不同，是本次按需求
 * 单独指定的页大小）。workspaceId 传 '__default__' 时按 workspace_id IS NULL 过滤（默认单
 * Workspace 凭证），传具体 ID 按该 workspace 过滤，不传则不过滤（返回全部 workspace 的数据，
 * 供内部无需分页的场景复用）。
 *
 * Lists cached whitelist addresses for frontend display, with pagination support (matching the
 * same pagination pattern as list() in fireblocks-vault-address-service.js, defaulting to 10 per
 * page — different from the Vault address cache's default of 20, a page size specifically called
 * for by this feature's requirements). workspaceId of '__default__' filters by workspace_id IS NULL
 * (the default single-workspace credentials); a specific ID filters by that workspace; omitted
 * means no filter (returns data across all workspaces, reused by internal non-paginated scenarios).
 */
async function list({ workspaceId, page = 1, pageSize = 10 } = {}) {
  const safePage     = Math.max(parseInt(page) || 1, 1);
  const safePageSize = Math.min(Math.max(parseInt(pageSize) || 10, 1), 500);
  if (!dbClient.isConfigured()) return { items: [], total: 0, page: safePage, pageSize: safePageSize };
  try {
    const whereParams = [];
    let where = '';
    if (workspaceId === '__default__') {
      where = 'WHERE workspace_id IS NULL';
    } else if (workspaceId) {
      whereParams.push(workspaceId);
      where = 'WHERE workspace_id = $1';
    }

    const countResult = await dbClient.query(
      `SELECT COUNT(*) FROM fireblocks_whitelisted_addresses ${where}`, whereParams
    );
    const total = parseInt(countResult.rows[0].count, 10);

    const listParams = [...whereParams, safePageSize, (safePage - 1) * safePageSize];
    const result = await dbClient.query(
      `SELECT id, workspace_id, wallet_type, wallet_id, wallet_name, asset_id, address, tag, network, synced_at
       FROM fireblocks_whitelisted_addresses ${where}
       ORDER BY synced_at DESC LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );
    return { items: result.rows, total, page: safePage, pageSize: safePageSize };
  } catch (e) {
    console.warn('[FB Whitelist Addr] 查询列表失败:', e.message);
    return { items: [], total: 0, page: safePage, pageSize: safePageSize };
  }
}

/** 删除某个 workspace 名下缓存的全部白名单地址——语义与 fireblocks-vault-address-service.js 的
 *  deleteByWorkspace() 完全对称，同样由 workspace 删除路由调用，best-effort 不阻断删除本身 */
/** Deletes all cached whitelist addresses under a workspace — semantics exactly mirror
 *  deleteByWorkspace() in fireblocks-vault-address-service.js, likewise called by the
 *  workspace-deletion route, best-effort and never blocks the deletion itself */
async function deleteByWorkspace(workspaceId) {
  if (!dbClient.isConfigured() || !workspaceId) return 0;
  try {
    const result = await dbClient.query(`DELETE FROM fireblocks_whitelisted_addresses WHERE workspace_id = $1`, [workspaceId]);
    return result.rowCount || 0;
  } catch (e) {
    console.warn(`[FB Whitelist Addr] deleteByWorkspace 失败 (workspaceId=${workspaceId}):`, e.message);
    return 0;
  }
}

module.exports = {
  syncAddresses, resolveWallet, list, deleteByWorkspace,
  upsertFromWalletAssetAddedEvent, handleWalletAssetAddedWebhook, handleWalletAssetRemovedWebhook,
  pickConfirmClientId,
  // 导出供测试 / exported for tests
  syncWallets,
};
