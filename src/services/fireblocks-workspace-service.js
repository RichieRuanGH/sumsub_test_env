'use strict';
/**
 * Fireblocks 多 Workspace 凭证管理（供 travel-rule.html 前端 Workspace 面板调用）。
 * Fireblocks multi-workspace credential management (used by the Workspace panel in travel-rule.html).
 *
 * 2026-08-14 改为数据库存储（此前是 auth/ 目录下的 .key 文件 + config/fireblocks-workspaces.json，
 * 排查远端 EROFS 报错时发现：远端部署脚本把 auth/ 挂载成了只读、config/ 干脆没挂载，导致新增
 * Workspace 要么直接写入失败，要么写成功了也会在下次重新部署时静默丢失——本质原因是这套"本地文件
 * 靠 bind mount 续命"的架构在容器化部署下天然脆弱）。现在私钥用 AES-256-GCM 加密后存进
 * fireblocks_workspaces 表（见 src/services/credential-crypto.js，与 sumsub_credentials 表同一套
 * 加密方案），彻底不用再关心某个部署环境有没有正确挂载 auth/、config/ 这两个目录。
 *
 * 新增 workspace 时：
 *   1. 私钥 PEM 文本加密后写入 fireblocks_workspaces 表（INSERT ... ON CONFLICT DO UPDATE）
 *   2. 立即更新本模块内的同步内存缓存 workspaceCache（同一进程内马上生效，无需重启——因为
 *      fireblocks-client.js 的凭证解析全程是同步调用链，见该文件头部注释，缓存必须是同步 Map，
 *      不能做成每次都 await 查库）
 *
 * 兼容性：仍然保留对 config.fireblocks.workspaces（旧的 config/fireblocks-workspaces.json 文件式
 * 配置）的只读兜底——查找某个 workspaceId 时先查数据库缓存，查不到再退回旧文件配置，不会因为这次
 * 改造导致尚未迁移进数据库的旧 workspace 突然失效。新增/改名/删除操作只作用于数据库，不再写文件。
 *
 * 2026-08-14 switched to database storage (previously .key files under auth/ +
 * config/fireblocks-workspaces.json — discovered while debugging a remote EROFS error: the remote
 * deploy script mounted auth/ read-only and never mounted config/ at all, so adding a Workspace
 * either failed outright or silently succeeded only to be lost on the next redeploy — the root
 * cause being that this "local file kept alive by a bind mount" architecture is inherently fragile
 * under containerized deployment). The private key is now AES-256-GCM encrypted and stored in the
 * fireblocks_workspaces table (see src/services/credential-crypto.js, the same encryption scheme
 * used by the sumsub_credentials table) — no more depending on whether a given deployment
 * environment happens to have auth/ and config/ mounted correctly.
 *
 * When adding a workspace:
 *   1. The private key PEM text is encrypted and written to the fireblocks_workspaces table
 *      (INSERT ... ON CONFLICT DO UPDATE)
 *   2. The in-process synchronous in-memory cache (workspaceCache) is updated immediately (takes
 *      effect within the same process, no restart needed — fireblocks-client.js's credential
 *      resolution is a fully synchronous call chain end to end, see its header comment, so the
 *      cache must stay a plain sync Map rather than an awaited DB query on every call)
 *
 * Backward compatibility: a read-only fallback to config.fireblocks.workspaces (the old
 * config/fireblocks-workspaces.json file-based config) is kept — looking up a workspaceId checks
 * the database-backed cache first, falling back to the old file config if not found there, so any
 * workspace not yet migrated into the database doesn't suddenly stop working. Add/rename/delete now
 * only touch the database, never the file.
 */
const config = require('../config');
const dbClient = require('./db-client');
const credentialCrypto = require('./credential-crypto');

function maskApiKey(key) {
  if (!key) return null;
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

// 数据库支持的 workspace 的同步内存缓存：id -> { label, apiKey, privateKey, apiUrl }
// （privateKey 是解密后的 PEM 原文——fireblocks-client.js 直接把它传给
// FireblocksAuthModule.forRoot() 的 config.privateKey，该模块本来就同时支持 privateKey 原文
// 和 privateKeyPath 两种传参方式，见 modules/src/fireblocks-auth/fireblocks-auth.service.js）
// Synchronous in-memory cache of DB-backed workspaces: id -> { label, apiKey, privateKey, apiUrl }
// (privateKey is the decrypted PEM text — fireblocks-client.js passes it straight through to
// FireblocksAuthModule.forRoot()'s config.privateKey, which already supports either raw privateKey
// text or a privateKeyPath, see modules/src/fireblocks-auth/fireblocks-auth.service.js)
let workspaceCache = new Map();

/**
 * 从数据库全量重新加载 workspaceCache。启动时调用一次（见 src/index.js），之后每次
 * add()/remove()/updateLabel() 成功后增量更新缓存，不需要每次都整表重查——之所以启动时还是选择
 * "整表加载进同步 Map"而不是照搬 sumsub-client.js 那套"按需异步预热"模式，是因为 Fireblocks
 * Workspace 数量天然很小（一家公司通常只有几个 Workspace，不是按客户数量增长的多租户凭证），
 * 全量常驻内存的成本可以忽略，换来的是所有调用方都不需要在每个入口插入 await 预热逻辑
 * （fireblocks-client.js 现有 13 个业务函数全部是同步调用链，逐个改造成本远高于全量常驻缓存）。
 *
 * Fully reloads workspaceCache from the database. Called once at startup (see src/index.js); after
 * that, every successful add()/remove()/updateLabel() incrementally updates the cache instead of
 * re-querying the whole table each time. This function still does a startup-time "load the whole
 * table into a synchronous Map" instead of mirroring sumsub-client.js's "lazy async pre-warm per
 * request" pattern because Fireblocks Workspace counts are naturally small (a company typically has
 * only a handful of Workspaces — this isn't a per-customer multi-tenant credential set that grows
 * unbounded); keeping the whole set resident in memory costs nothing, and in exchange no caller
 * needs an `await` pre-warm step inserted at every entry point (fireblocks-client.js's 13 existing
 * business functions are all synchronous call chains — retrofitting each one would cost far more
 * than just keeping a full in-memory cache).
 */
async function reloadCache() {
  if (!dbClient.isConfigured()) {
    console.warn('[FB Workspace] 数据库未配置，跳过加载 Workspace 缓存（新增 Workspace 功能将不可用）');
    return;
  }
  // EC2 的部署顺序是"先 docker compose up -d 启动新应用、再跑 db-migrate.sh"（见 scripts/ec2-remote-deploy.sh），所以新代码
  // 启动的那几秒里，迁移 048 加的 network_type 列可能还不存在。此时查询会报 42703（undefined_column）——如果让它直接失败，
  // 整个 Workspace 凭证缓存加载不出来，看起来像 Workspace 全部丢失（直到重启才恢复）。所以遇到 42703 就退回不带该列的旧查询，
  // 网络类型暂按默认 mainnet 处理（迁移跑完后下次 reloadCache / 重启就是真实值；这几秒内也不会写任何资产表，见 asset-code-service.js）。
  // EC2's deploy order is "docker compose up -d starts the new app, THEN db-migrate.sh runs" (see
  // scripts/ec2-remote-deploy.sh), so in the few seconds after the new code starts, the network_type column added by migration 048
  // may not exist yet. The query then fails with 42703 (undefined_column) — letting that fail outright would leave the whole
  // Workspace credential cache unloaded and look like every Workspace vanished (until a restart). So on 42703 it falls back to the
  // old query without that column, treating the network type as the default mainnet for now (once the migration has run, the next
  // reloadCache / restart sees the real value; no asset table is written in those seconds either, see asset-code-service.js).
  let result;
  try {
    result = await dbClient.query(
      `SELECT id, label, api_key, secret_key_pem_enc, api_url, webhook_id, network_type FROM fireblocks_workspaces`
    );
  } catch (e) {
    if (e?.code !== '42703') throw e;
    console.warn('[FB Workspace] fireblocks_workspaces 还没有 network_type 列（迁移 048 尚未执行），先按旧结构加载，网络类型暂按 mainnet');
    result = await dbClient.query(
      `SELECT id, label, api_key, secret_key_pem_enc, api_url, webhook_id FROM fireblocks_workspaces`
    );
  }
  const next = new Map();
  for (const row of result.rows) {
    try {
      next.set(row.id, {
        label: row.label || row.id,
        apiKey: row.api_key,
        privateKey: credentialCrypto.decrypt(row.secret_key_pem_enc),
        apiUrl: row.api_url,
        webhookId: row.webhook_id || null,
        networkType: row.network_type === 'testnet' ? 'testnet' : 'mainnet',
      });
    } catch (e) {
      console.error(`[FB Workspace] 解密失败，跳过 (id=${row.id}):`, e.message);
    }
  }
  workspaceCache = next;
  console.log(`[FB Workspace] 已从数据库加载 ${workspaceCache.size} 个 Workspace`);
}

/** 同步读取——fireblocks-client.js 用这个而不是直接碰 workspaceCache，保持缓存的实现细节封装在本文件内 */
/** Synchronous read — fireblocks-client.js uses this instead of touching workspaceCache directly, keeping the cache's implementation details encapsulated in this file */
function getCachedCreds(id) {
  return id ? workspaceCache.get(id) || null : null;
}

function hasCached(id) {
  return !!(id && workspaceCache.has(id));
}

/** 列出所有已配置的 workspace（含顶层默认凭证，标记 isDefault），供前端表格渲染 + 判断某 webhook 的 workspaceId 是否已知 */
/** Lists all configured workspaces (including the top-level default credentials, flagged isDefault) — for the frontend table and for checking whether a webhook's workspaceId is known */
function list() {
  const items = [];
  if (config.fireblocks.apiKey) {
    items.push({
      id              : '(default)',
      label           : '默认 / 单 Workspace 凭证',
      apiKeyMasked    : maskApiKey(config.fireblocks.apiKey),
      secretConfigured: require('fs').existsSync(config.fireblocks.secretKeyPath),
      secretKeyFile   : require('path').basename(config.fireblocks.secretKeyPath),
      isDefault       : true,
      networkType     : config.fireblocks.networkType, // 来自 FIREBLOCKS_NETWORK_TYPE，只读 / from FIREBLOCKS_NETWORK_TYPE, read-only
    });
  }
  for (const [id, ws] of workspaceCache.entries()) {
    items.push({
      id,
      label           : ws.label || id,
      apiKeyMasked    : maskApiKey(ws.apiKey),
      secretConfigured: true,
      secretKeyFile   : '(已加密存储于数据库)',
      isDefault       : false,
      networkType     : ws.networkType || 'mainnet',
      // 2026-08-26 新增：入站 webhook 验证改用这个字段（见文件头部注释），跟私钥一样不在列表里
      // 明文展示，只标"是否已配置"——这个值虽然不是私钥，但功能上是一个共享密钥，泄露了就等于
      // 谁都能伪造这个 workspace 的 webhook，展示上比照私钥的处理方式，不直接回显原文。
      // 2026-08-26 addition: inbound webhook verification now uses this field (see the file header
      // comment) — like the private key, not shown in plaintext in the list, only whether it's
      // configured. Though not literally a private key, functionally it behaves as a shared
      // secret — leaking it lets anyone forge webhooks for this workspace, so it's displayed the
      // same cautious way as the private key rather than echoed back as-is.
      webhookIdConfigured: !!ws.webhookId,
      webhookIdMasked    : ws.webhookId ? maskApiKey(ws.webhookId) : null,
    });
  }
  // 旧文件式配置里尚未迁移进数据库的 workspace（数据库缓存里没有同 id 的条目才展示，避免同一个
  // workspace 因为两边都有记录而在列表里重复出现两次）
  // Workspaces still on the old file-based config that haven't been migrated into the database yet
  // (only shown when the DB cache has no entry with the same id, to avoid the same workspace
  // appearing twice in the list because it exists in both places)
  for (const [id, ws] of Object.entries(config.fireblocks.workspaces || {})) {
    if (workspaceCache.has(id)) continue;
    items.push({
      id,
      label           : ws.label || id,
      apiKeyMasked    : maskApiKey(ws.apiKey),
      secretConfigured: require('fs').existsSync(ws.secretKeyPath),
      secretKeyFile   : require('path').basename(ws.secretKeyPath) + '（旧版文件存储，建议重新添加迁移到数据库）',
      isDefault       : false,
      networkType     : ws.networkType || config.fireblocks.networkType,
    });
  }
  return items;
}

/**
 * 新增/覆盖一个 workspace 的凭证。
 * webhookId 是这个 workspace 在 Fireblocks 控制台配置的 webhook 订阅本身的固定ID（见
 * fireblocks-signature.js 头部注释，2026-08-26 新增，用来替代之前从未真正生效过的签名验证）——
 * 不强制必填，是考虑到"只想轮换 API Key/私钥、这次不想重填 webhookId"这种场景：不传/传空时用
 * COALESCE 保留数据库里已有的值，不会被静默清空；真的想清空只能显式传空字符串（前端目前没有
 * 提供清空入口，只有"新增/更新"表单）。新增一个全新 workspace 时如果留空，这个 workspace 在
 * 补上 webhookId 之前收不到任何真实 webhook——这是有意的（宁可"收不到"也不要"不验证就收"）。
 *
 * Adds/overwrites the credentials for one workspace.
 * webhookId is the fixed ID of this workspace's configured webhook subscription in the Fireblocks
 * console (see the header comment on fireblocks-signature.js; added 2026-08-26 to replace the
 * signature check that turned out to have never actually worked) — not required, to accommodate
 * "just rotating the API Key/private key, don't want to re-enter webhookId this time": omitting it
 * COALESCEs to the existing database value rather than silently wiping it; actually clearing it
 * requires explicitly passing an empty string (the frontend currently only offers an add/update
 * form, no clear action). Leaving it blank on a brand-new workspace means that workspace receives
 * no real webhooks until webhookId is filled in — this is intentional (better to receive nothing
 * than to accept unverified).
 */
async function add({ id, label, apiKey, secretKeyPem, webhookId, networkType }) {
  if (!id)      throw new Error('workspaceId is required');
  if (!apiKey)  throw new Error('apiKey is required');
  if (!secretKeyPem || !secretKeyPem.includes('PRIVATE KEY')) {
    throw new Error('secretKeyPem 不是有效的 PEM 私钥内容（应包含 "PRIVATE KEY" 头部）');
  }
  if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法保存 Workspace 凭证');

  // 网络类型（mainnet / testnet）：新增全新 workspace 时必须明确选择，不做默认、也不做 API 探测——它决定该
  // workspace 读写哪一张 Fireblocks 资产公共表（见 asset-code-service.js）。覆盖已有 workspace（比如只是
  // 轮换密钥）时可以省略，沿用库里已有的值。
  // Network type (mainnet / testnet): must be chosen explicitly when adding a brand-new workspace — no default
  // and no API probing; it decides which Fireblocks asset public table this workspace reads/writes (see
  // asset-code-service.js). May be omitted when overwriting an existing workspace (e.g. just rotating keys),
  // keeping the stored value.
  if (networkType !== undefined && networkType !== null && networkType !== '') assertNetworkType(networkType);
  const existingCached = workspaceCache.get(id);
  if (!networkType && !existingCached) {
    throw new Error('networkType is required for a new workspace (mainnet or testnet)');
  }
  const resolvedNetworkType = networkType || existingCached.networkType || 'mainnet';

  const resolvedLabel = label || id;
  const apiUrl = 'https://api.fireblocks.io';
  const encrypted = credentialCrypto.encrypt(secretKeyPem);

  const result = await dbClient.query(
    `INSERT INTO fireblocks_workspaces (id, label, api_key, secret_key_pem_enc, api_url, webhook_id, network_type, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (id) DO UPDATE SET
       label = EXCLUDED.label, api_key = EXCLUDED.api_key,
       secret_key_pem_enc = EXCLUDED.secret_key_pem_enc, api_url = EXCLUDED.api_url,
       webhook_id = COALESCE(NULLIF(EXCLUDED.webhook_id, ''), fireblocks_workspaces.webhook_id),
       network_type = EXCLUDED.network_type,
       updated_at = NOW()
     RETURNING webhook_id`,
    [id, resolvedLabel, apiKey, encrypted, apiUrl, webhookId || null, resolvedNetworkType]
  );
  const resolvedWebhookId = result.rows[0]?.webhook_id || null;

  // 立即在内存中生效，同一进程内其它请求马上就能用这个新 workspace，不用等下次 reloadCache()
  // Takes effect immediately in memory — other requests within the same process can use this new
  // workspace right away, no need to wait for the next reloadCache()
  workspaceCache.set(id, { label: resolvedLabel, apiKey, privateKey: secretKeyPem, apiUrl, webhookId: resolvedWebhookId, networkType: resolvedNetworkType });

  // 如果这个 id 之前是走旧文件式配置的，数据库里现在有了更新的一份，内存里的旧文件配置条目
  // 不再需要（列表展示时优先取数据库缓存，见 list()），这里不必特意清理 config.fireblocks.workspaces。
  // If this id previously lived in the old file-based config, the database now holds a newer copy —
  // the old in-memory file-config entry no longer needs cleanup here (list() already prefers the DB
  // cache when displaying), so there's no need to specifically clear config.fireblocks.workspaces.

  return {
    id, label: resolvedLabel, apiKeyMasked: maskApiKey(apiKey), secretConfigured: true, isDefault: false, networkType: resolvedNetworkType,
    webhookIdConfigured: !!resolvedWebhookId, webhookIdMasked: resolvedWebhookId ? maskApiKey(resolvedWebhookId) : null,
  };
}

/**
 * 删除一个 workspace 的凭证。顶层"默认/单 workspace"凭证（id='(default)'）不是这套动态多
 * workspace 机制管理的对象，禁止在此删除（要移除只能改 .env）。
 *
 * 其它数据表（fireblocks_vault_addresses / fireblocks_whitelisted_addresses 地址缓存、
 * fireblocks_workspace_sumsub_bindings 凭证绑定、travel_rule_company_clients.fireblocks_workspace_id）
 * 里的 workspaceId 只是松散字符串引用、没有数据库外键约束，删除这里的凭证后那些引用会变成
 * "指向一个已不存在凭证的 workspaceId"——不会报错，只是该 workspace 的实时 API 调用会失效、退回
 * 中间表缓存或系统默认凭证的既有兜底路径。本函数不去扫描/清理这些引用（路由层
 * fireblocks-routes.js 的 DELETE /workspaces/:id 会做进一步的关联清理）。
 *
 * Deletes a workspace's credentials. The top-level "default/single workspace" credentials
 * (id='(default)') aren't managed by this dynamic multi-workspace mechanism — deleting them here is
 * disallowed (removing them requires editing .env instead).
 *
 * Other tables (the fireblocks_vault_addresses / fireblocks_whitelisted_addresses address caches,
 * fireblocks_workspace_sumsub_bindings credential bindings,
 * travel_rule_company_clients.fireblocks_workspace_id) only hold workspaceId as a loose string
 * reference with no database foreign key — after deleting the credentials here, those references
 * become "pointing at a workspaceId whose credentials no longer exist": not an error, just that
 * workspace's live API calls stop working and fall back to the existing intermediate-table-cache/
 * system-default paths. This function does not scan/clean up those references (the route layer's
 * DELETE /workspaces/:id in fireblocks-routes.js does the further related cleanup).
 */
async function remove(id) {
  if (!id || id === '(default)') throw new Error('cannot delete the default/single-workspace credentials');

  const inDb = workspaceCache.has(id);
  const inLegacyFile = !!config.fireblocks.workspaces[id];
  if (!inDb && !inLegacyFile) throw new Error(`workspace not found: ${id}`);

  if (inDb) {
    if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法删除 Workspace 凭证');
    await dbClient.query(`DELETE FROM fireblocks_workspaces WHERE id = $1`, [id]);
    workspaceCache.delete(id);
  }

  // 旧文件式配置里的遗留条目一并清理（纯内存操作，不再写回 JSON 文件——文件本身已不是
  // 持久化的权威来源，留着旧文件不动，仅内存里不再展示/使用这个 id）
  // Also clean up any leftover entry in the old file-based config (in-memory only, no longer
  // written back to the JSON file — the file itself is no longer the authoritative persistence
  // source; it's simply left untouched on disk, this id just stops being shown/used in memory)
  if (inLegacyFile) delete config.fireblocks.workspaces[id];

  return { id, deleted: true };
}

/**
 * 只改 label（和可选的 webhookId），不动凭证本身（apiKey/私钥不变）——凭证轮换必须走 add()。
 * webhookId 传 undefined 表示不改；传空字符串会清空（用于收回一个填错的值）。加 webhookId 参数
 * 是为了让已有 workspace（比如已经在跑生产流量的 CloudTech-Staging）能单独补一次 webhookId，
 * 不必重新走一遍"选私钥文件"的 add() 流程。
 *
 * Renames only the label (and optionally webhookId), leaving credentials themselves untouched
 * (apiKey/private key unchanged) — rotating credentials must go through add(). webhookId as
 * undefined means "leave unchanged"; an empty string clears it (for retracting a mistaken value).
 * The webhookId param exists so an existing workspace (e.g. CloudTech-Staging, already carrying
 * live production traffic) can have its webhookId filled in separately, without going through
 * add()'s "pick a private-key file" flow again.
 */
async function updateLabel(id, label, webhookId) {
  if (!id || id === '(default)') throw new Error('cannot rename the default/single-workspace credentials');
  if (!label) throw new Error('label is required');

  const cached = workspaceCache.get(id);
  if (cached) {
    if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法更新 Workspace');
    if (webhookId !== undefined) {
      await dbClient.query(`UPDATE fireblocks_workspaces SET label = $2, webhook_id = $3, updated_at = NOW() WHERE id = $1`, [id, label, webhookId || null]);
      cached.webhookId = webhookId || null;
    } else {
      await dbClient.query(`UPDATE fireblocks_workspaces SET label = $2, updated_at = NOW() WHERE id = $1`, [id, label]);
    }
    cached.label = label;
    return { id, label, apiKeyMasked: maskApiKey(cached.apiKey), secretConfigured: true, isDefault: false, networkType: cached.networkType || 'mainnet', webhookIdConfigured: !!cached.webhookId, webhookIdMasked: cached.webhookId ? maskApiKey(cached.webhookId) : null };
  }

  const legacyEntry = config.fireblocks.workspaces[id];
  if (!legacyEntry) throw new Error(`workspace not found: ${id}`);
  legacyEntry.label = label; // 旧文件式配置只在内存里改名，不再写回 JSON 文件 / old file-based config is renamed in memory only, no longer written back to the JSON file
  return { id, label, apiKeyMasked: maskApiKey(legacyEntry.apiKey), secretConfigured: true, isDefault: false, webhookIdConfigured: false, webhookIdMasked: null };
}

/** 校验网络类型取值，只允许 'mainnet' / 'testnet' */
/** Validates a network type — only 'mainnet' / 'testnet' are allowed */
function assertNetworkType(networkType) {
  if (networkType !== 'mainnet' && networkType !== 'testnet') {
    throw new Error(`networkType must be 'mainnet' or 'testnet' (got: ${networkType})`);
  }
}

/**
 * 单独修改一个 workspace 的网络类型（mainnet / testnet），不动凭证本身。
 * 改完只影响"之后"该 workspace 读写哪张资产公共表；已经写进公共表的行不会被迁移或删除（它们是按资产本身
 * 记的，不属于某个 workspace）。默认 / 单 workspace 凭证的网络类型来自环境变量 FIREBLOCKS_NETWORK_TYPE，
 * 不能在这里改。
 * Changes only a workspace's network type (mainnet / testnet), leaving the credentials untouched. It only
 * affects which asset public table the workspace reads/writes FROM NOW ON; rows already written to a public
 * table are neither migrated nor deleted (they're recorded per asset, not per workspace). The default /
 * single-workspace credentials take their network type from the FIREBLOCKS_NETWORK_TYPE env var and can't be
 * changed here.
 */
async function updateNetworkType(id, networkType) {
  if (!id || id === '(default)') throw new Error("the default/single-workspace credentials' network type comes from the FIREBLOCKS_NETWORK_TYPE env var and can't be changed here");
  assertNetworkType(networkType);

  const cached = workspaceCache.get(id);
  if (cached) {
    if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法更新 Workspace');
    await dbClient.query(`UPDATE fireblocks_workspaces SET network_type = $2, updated_at = NOW() WHERE id = $1`, [id, networkType]);
    cached.networkType = networkType;
    return { id, networkType, label: cached.label, isDefault: false };
  }

  const legacyEntry = config.fireblocks.workspaces[id];
  if (!legacyEntry) throw new Error(`workspace not found: ${id}`);
  legacyEntry.networkType = networkType; // 旧文件式配置只在内存里改，不写回 JSON 文件 / old file-based config is changed in memory only, not written back to the JSON file
  return { id, networkType, label: legacyEntry.label, isDefault: false };
}

/**
 * 某个 workspace 属于主网还是测试网（'mainnet' / 'testnet'）——决定资产转换时读写哪张公共表。
 * 同步函数（读内存缓存）。workspaceId 缺省 / '(default)' / 在库里和旧配置里都找不到时，用默认凭证的
 * config.fireblocks.networkType（环境变量 FIREBLOCKS_NETWORK_TYPE），与 fireblocks-client.js 里"找不到
 * 就回退默认凭证"的行为保持一致。
 * Whether a workspace is mainnet or testnet ('mainnet' / 'testnet') — decides which public table asset
 * conversion reads/writes. Synchronous (reads the in-memory cache). When workspaceId is missing /
 * '(default)' / found neither in the database nor in the legacy config, it uses the default credentials'
 * config.fireblocks.networkType (the FIREBLOCKS_NETWORK_TYPE env var), matching fireblocks-client.js's
 * "fall back to the default credentials when not found" behavior.
 */
function getNetworkType(workspaceId) {
  if (workspaceId && workspaceId !== '(default)') {
    const cached = workspaceCache.get(workspaceId);
    if (cached) return cached.networkType || 'mainnet';
    const legacy = config.fireblocks.workspaces?.[workspaceId];
    if (legacy?.networkType) return legacy.networkType;
  }
  return config.fireblocks.networkType;
}

module.exports = { list, add, remove, updateLabel, updateNetworkType, getNetworkType, reloadCache, getCachedCreds, hasCached };
