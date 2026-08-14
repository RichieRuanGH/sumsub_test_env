'use strict';
/**
 * Fireblocks REST API 客户端
 * Fireblocks REST API client
 * 使用 RS256 JWT 签名认证（API Key + RSA 私钥）
 * Uses RS256 JWT signature authentication (API Key + RSA private key)
 *
 * 实际的 JWT 签名与请求逻辑已抽取到 modules/src/fireblocks-auth（可独立发布为 npm 包），
 * 本文件只是把项目 config.js 的凭证接入该模块，并保留旧的业务函数（freeze/unfreeze/getVaultAddress）
 * 以免改动调用方。
 * The actual JWT signing/request logic now lives in modules/src/fireblocks-auth (publishable as a
 * standalone npm package). This file just wires the project's config.js credentials into that
 * module and keeps the old business-level functions (freeze/unfreeze/getVaultAddress) so callers
 * don't need to change.
 */
const fs = require('fs');
const { FireblocksAuthModule } = require('../../modules');
const workspaceService = require('./fireblocks-workspace-service');

// lazy-load config + service to avoid circular require and to only fail
// once credentials are actually needed (matches previous behavior)
//
// 多 workspace 支持：按 apiKey 缓存独立的 FireblocksAuthService 实例，
// 每个实例持有各自的 apiKey/私钥，互不影响。workspaceId 缺省或未在配置表中
// 找到匹配项时，回退到 config.fireblocks 顶层的默认凭证（向后兼容单 workspace 部署）。
// 凭证解析优先查 fireblocks-workspace-service.js 的数据库缓存（2026-08-14 起 Workspace 凭证
// 持久化到数据库，不再依赖 auth/、config/ 目录是否正确挂载，见该文件头部注释），查不到再退回
// 旧版 config.fireblocks.workspaces（config/fireblocks-workspaces.json 文件式配置）兜底。
// Multi-workspace support: caches a separate FireblocksAuthService instance per apiKey, each
// holding its own apiKey/private key. When workspaceId is omitted or has no match anywhere, falls
// back to the top-level default credentials in config.fireblocks (backward-compatible with
// single-workspace deployments). Credential resolution first checks
// fireblocks-workspace-service.js's database-backed cache (Workspace credentials have been
// persisted to the database since 2026-08-14, no longer depending on whether auth/ and config/ are
// correctly mounted — see that file's header comment), falling back to the old
// config.fireblocks.workspaces (config/fireblocks-workspaces.json file-based config) if not found there.
const _services = new Map();

/** 解析给定 workspaceId 对应的凭证配置（未命中时回退默认凭证） */
/** Resolves the credential config for a given workspaceId (falls back to default credentials on miss) */
function resolveCreds(workspaceId) {
  const cfg = require('../config').fireblocks;
  if (workspaceId) {
    const dbCreds = workspaceService.getCachedCreds(workspaceId);
    if (dbCreds) return dbCreds; // { label, apiKey, privateKey, apiUrl }
    if (cfg.workspaces?.[workspaceId]) return cfg.workspaces[workspaceId]; // legacy file-based fallback, { label, apiKey, secretKeyPath, apiUrl }
    console.warn(`[FB API] workspaceId=${workspaceId} 未在数据库/fireblocks-workspaces.json 中配置，回退到默认凭证`);
  }
  return { apiKey: cfg.apiKey, secretKeyPath: cfg.secretKeyPath, apiUrl: cfg.apiUrl };
}

function service(workspaceId) {
  const creds = resolveCreds(workspaceId);
  const cacheKey = creds.apiKey || 'default';
  if (_services.has(cacheKey)) return _services.get(cacheKey);
  // creds.privateKey（数据库来源，已解密的 PEM 原文）优先于 creds.secretKeyPath（旧文件式配置/
  // 默认凭证）——FireblocksAuthModule 底层的 FireblocksAuthService 本来就同时支持这两种传参，
  // 见 modules/src/fireblocks-auth/fireblocks-auth.service.js
  // creds.privateKey (from the database, already-decrypted PEM text) takes priority over
  // creds.secretKeyPath (the old file-based config / default credentials) — the underlying
  // FireblocksAuthService already supports either form of input, see
  // modules/src/fireblocks-auth/fireblocks-auth.service.js
  const instance = FireblocksAuthModule.forRoot({
    apiKey: creds.apiKey,
    ...(creds.privateKey ? { privateKey: creds.privateKey } : { privateKeyPath: creds.secretKeyPath }),
    apiUrl: creds.apiUrl,
  }).service;
  _services.set(cacheKey, instance);
  return instance;
}

/** 是否已配置 Fireblocks API 凭证（可选按 workspaceId 检查） */
/** Whether usable Fireblocks API credentials are configured (optionally checked per workspaceId) */
function isConfigured(workspaceId) {
  const creds = resolveCreds(workspaceId);
  return !!(creds.apiKey && (creds.privateKey || (creds.secretKeyPath && fs.existsSync(creds.secretKeyPath))));
}

/** 给定 workspaceId 是否已登记过凭证（数据库或旧版文件配置，不含默认凭证兜底判断） */
/** Whether the given workspaceId has registered credentials (database or the old file-based config, does not consider the default-credential fallback) */
function isKnownWorkspace(workspaceId) {
  if (!workspaceId) return false;
  if (workspaceService.hasCached(workspaceId)) return true;
  const cfg = require('../config').fireblocks;
  return !!cfg.workspaces?.[workspaceId];
}

/**
 * 冻结 Fireblocks 交易（阻止资金划转）
 * Freezes a Fireblocks transaction (blocks the fund transfer)
 * POST /v1/transactions/{txId}/freeze
 */
async function freezeTransaction(txId, workspaceId) {
  const path = `/v1/transactions/${encodeURIComponent(txId)}/freeze`;
  const data = await service(workspaceId).post(path);
  console.log(`[FB API] 冻结交易 ${txId} (workspace=${workspaceId || 'default'}):`, JSON.stringify(data));
  return data;
}

/**
 * 解冻 Fireblocks 交易（恢复资金划转）
 * Unfreezes a Fireblocks transaction (restores the fund transfer)
 * POST /v1/transactions/{txId}/unfreeze
 */
async function unfreezeTransaction(txId, workspaceId) {
  const path = `/v1/transactions/${encodeURIComponent(txId)}/unfreeze`;
  const data = await service(workspaceId).post(path);
  console.log(`[FB API] 解冻交易 ${txId} (workspace=${workspaceId || 'default'}):`, JSON.stringify(data));
  return data;
}

/**
 * 查询 Fireblocks 交易详情（含当前状态，用于冻结/解冻操作前确认交易状态）
 * Queries Fireblocks transaction details (including current status, to confirm state before freeze/unfreeze)
 * GET /v1/transactions/{txId}
 */
async function getTransaction(txId, workspaceId) {
  const path = `/v1/transactions/${encodeURIComponent(txId)}`;
  return service(workspaceId).get(path);
}

/**
 * 查询 Vault 账户指定资产的钱包地址
 * Queries the wallet address for a given asset in a Vault account
 * GET /v1/vault/accounts/{vaultAccountId}/{assetId}/addresses
 *
 * 优先返回 Permanent 类型地址，否则返回列表第一项
 * Prefers returning a Permanent-type address, otherwise returns the first item in the list
 * @param {string|number} vaultAccountId
 * @param {string} assetId - 如 "ETH", "ETH_TEST5"
 * @param {string} assetId - e.g. "ETH", "ETH_TEST5"
 * @returns {Promise<string|null>} 钱包地址字符串，失败返回 null
 * @returns {Promise<string|null>} Wallet address string, or null on failure
 */
async function getVaultAddress(vaultAccountId, assetId, workspaceId) {
  const path = `/v1/vault/accounts/${encodeURIComponent(vaultAccountId)}/${encodeURIComponent(assetId)}/addresses`;
  const data = await service(workspaceId).get(path);
  // Fireblocks API 返回直接数组 [{address, type, ...}]，非 {addresses:[...]}
  // Fireblocks API returns a direct array [{address, type, ...}], not {addresses:[...]}
  const addrs = Array.isArray(data) ? data : (data?.addresses || []);
  if (!addrs.length) {
    console.warn(`[FB API] vault=${vaultAccountId} asset=${assetId} 无地址记录`);
    return null;
  }
  const perm = addrs.find(a => (a.type || '').toLowerCase() === 'permanent');
  const addr = (perm || addrs[0])?.address || null;
  console.log(`[FB API] vault=${vaultAccountId} asset=${assetId} → ${addr || '(无地址)'}`);
  return addr;
}

/**
 * 枚举 Vault 账户列表（分页），用于同步本方钱包地址缓存（钱包归属权判断的依据）
 * Enumerates Vault accounts (paginated), used to sync the local wallet-address cache
 * (the basis for wallet-ownership determination)
 * GET /v1/vault/accounts_paged
 */
async function listVaultAccounts(workspaceId) {
  const accounts = [];
  let after;
  for (;;) {
    const qs = after ? `?limit=100&after=${encodeURIComponent(after)}` : '?limit=100';
    const page = await service(workspaceId).get(`/v1/vault/accounts_paged${qs}`);
    const items = page?.accounts || [];
    accounts.push(...items);
    after = page?.paging?.after;
    if (!after || !items.length) break;
  }
  return accounts;
}

/**
 * 查询白名单外部钱包（External Wallet）指定资产的地址。跨 Workspace/跨组织转账、或转给
 * 已加入地址簿的第三方钱包时，Fireblocks webhook 的 destination/source 只带
 * { type: 'EXTERNAL_WALLET', id, name }，没有原始链上地址，需要用这个接口按 id+assetId 反查。
 * Queries the address for a given asset on a whitelisted External Wallet. For cross-workspace/
 * cross-organization transfers, or transfers to a third-party wallet already in the address book,
 * the Fireblocks webhook's destination/source only carries { type: 'EXTERNAL_WALLET', id, name } —
 * no raw on-chain address — so this endpoint resolves it by id+assetId.
 * GET /v1/external_wallets/{walletId}/{assetId}
 * @returns {Promise<string|null>}
 */
async function getExternalWalletAsset(walletId, assetId, workspaceId) {
  const path = `/v1/external_wallets/${encodeURIComponent(walletId)}/${encodeURIComponent(assetId)}`;
  const data = await service(workspaceId).get(path);
  console.log(`[FB API] externalWallet=${walletId} asset=${assetId} → ${data?.address || '(无地址)'}`);
  return data?.address || null;
}

/**
 * 查询白名单内部钱包（Internal Wallet，常见于把另一个 Fireblocks Workspace/组织的 Vault
 * 登记为"内部钱包"以实现跨 Workspace 转账）指定资产的地址，同上没有原始地址时用于按 id+assetId 反查。
 * Queries the address for a given asset on a whitelisted Internal Wallet (commonly used when
 * another Fireblocks Workspace's/organization's Vault is registered as an "internal wallet" to
 * enable cross-workspace transfers); same as above, resolves by id+assetId when no raw address is present.
 * GET /v1/internal_wallets/{walletId}/{assetId}
 * @returns {Promise<string|null>}
 */
async function getInternalWalletAsset(walletId, assetId, workspaceId) {
  const path = `/v1/internal_wallets/${encodeURIComponent(walletId)}/${encodeURIComponent(assetId)}`;
  const data = await service(workspaceId).get(path);
  console.log(`[FB API] internalWallet=${walletId} asset=${assetId} → ${data?.address || '(无地址)'}`);
  return data?.address || null;
}

/**
 * 枚举所有白名单外部钱包（含各自资产列表，每项资产自带 address/tag），用于同步本地
 * 白名单地址缓存（fireblocks-whitelist-address-service.js）
 * Enumerates all whitelisted External Wallets (including each one's asset list, each asset
 * carrying its own address/tag), used to sync the local whitelist-address cache
 * (fireblocks-whitelist-address-service.js)
 * GET /v1/external_wallets
 */
async function listExternalWallets(workspaceId) {
  const data = await service(workspaceId).get('/v1/external_wallets');
  return Array.isArray(data) ? data : (data?.wallets || []);
}

/**
 * 枚举所有白名单内部钱包（含各自资产列表），同上
 * Enumerates all whitelisted Internal Wallets (including each one's asset list), same as above
 * GET /v1/internal_wallets
 */
async function listInternalWallets(workspaceId) {
  const data = await service(workspaceId).get('/v1/internal_wallets');
  return Array.isArray(data) ? data : (data?.wallets || []);
}

/**
 * 查询 Fireblocks 支持的全部资产及其元数据（含每个资产所在的底层网络/链），用于把
 * Vault 地址缓存里的 asset_id（如 "USDT_ERC20"）解析成人类可读的网络/链名称。
 * nativeAsset 字段就是官方定义的"该资产实际运行在哪条链上"——对代币类资产（如
 * USDT_ERC20）指向其底层原生资产（ETH）；对原生资产本身（如 ETH、BTC）nativeAsset
 * 就是它自己。之所以查这个接口而不是从 asset_id 字符串猜（比如按下划线切出 "ERC20"
 * 后缀），是因为 Fireblocks 的 assetId 命名规则并不总是"资产_链"这种可靠模式（原生资产
 * 没有后缀，部分资产的后缀也不是标准链名缩写），字符串猜测不可靠，只有这个接口的数据是权威的。
 * Queries every asset Fireblocks supports and its metadata (including the underlying
 * network/chain each one runs on), used to resolve a Vault address cache row's asset_id (e.g.
 * "USDT_ERC20") into a human-readable network/chain name. The nativeAsset field is the officially
 * defined "which chain this asset actually runs on" — for token-type assets (e.g. USDT_ERC20) it
 * points to the underlying native asset (ETH); for a native asset itself (e.g. ETH, BTC),
 * nativeAsset is itself. This endpoint is queried instead of guessing from the asset_id string
 * (e.g. splitting off an "_ERC20" suffix) because Fireblocks' assetId naming isn't a reliably
 * parseable "asset_chain" pattern (native assets have no suffix, and not every suffix is a
 * standard chain abbreviation) — string-guessing is unreliable, only this endpoint's data is authoritative.
 * GET /v1/supported_assets
 */
async function getSupportedAssets(workspaceId) {
  const data = await service(workspaceId).get('/v1/supported_assets');
  return Array.isArray(data) ? data : (data?.assets || []);
}

/**
 * 查询单个资产的详细元数据（含所属链），用于处理 `vault_account.asset.added` webhook——
 * 该事件只带 assetId（如 "XRP_TEST"），不含链/网络信息，需要用这个接口按 assetId 反查
 * blockchainId（所属区块链 ID）/ onchain.name、onchain.symbol（链上名称/符号）/ assetClass
 * （NATIVE、FT 等资产类型）。与 getSupportedAssets() 不同：那个是批量列表用于离线构建
 * assetId → nativeAsset 映射表，这个是按需查单个资产的详细信息（含 blockchainId，批量列表
 * 接口不返回该字段）。
 * Queries a single asset's detailed metadata (including the chain it belongs to), used to handle
 * the `vault_account.asset.added` webhook — that event only carries an assetId (e.g. "XRP_TEST"),
 * no chain/network info, so this endpoint is used to look up blockchainId (the ID of the
 * blockchain it belongs to) / onchain.name, onchain.symbol (on-chain name/symbol) / assetClass
 * (asset type: NATIVE, FT, etc.) by assetId. Differs from getSupportedAssets(): that one is a bulk
 * list used to build an offline assetId -> nativeAsset lookup table; this one queries a single
 * asset's detail on demand (including blockchainId, which the bulk list endpoint doesn't return).
 * GET /v1/assets/{id}
 */
async function getAssetDetails(assetId, workspaceId) {
  const path = `/v1/assets/${encodeURIComponent(assetId)}`;
  return service(workspaceId).get(path);
}

/**
 * 创建一笔出金交易（Vault Account → 目标地址），供上下分「出金」流程调用。
 * Creates an outbound transaction (Vault Account -> destination address), used by the top-up/
 * withdraw feature's "withdraw" flow.
 * POST /v1/transactions
 */
async function createTransaction({ workspaceId, assetId, sourceVaultAccountId, destinationAddress, amount, note }) {
  const body = {
    assetId,
    source: { type: 'VAULT_ACCOUNT', id: String(sourceVaultAccountId) },
    destination: { type: 'ONE_TIME_ADDRESS', oneTimeAddress: { address: destinationAddress } },
    amount: String(amount),
    note: note || undefined,
  };
  const data = await service(workspaceId).post('/v1/transactions', JSON.stringify(body));
  console.log(`[FB API] 创建交易 vault=${sourceVaultAccountId} asset=${assetId} amount=${amount} → ${destinationAddress} (workspace=${workspaceId || 'default'}): id=${data?.id}`);
  return data;
}

// 供其他 app 层 service（freeze-coordinator-service.js 等）复用同一个 FireblocksAuthService 实例。
// 调用前请先用 isConfigured() 判断,未配置凭证时构造会抛出异常。
// Lets other app-level services reuse this same FireblocksAuthService instance. Callers should
// check isConfigured() first — construction throws if credentials aren't configured.
function getService(workspaceId) {
  return service(workspaceId);
}

/**
 * 测试给定 workspace 的 API Key + 私钥是否能通过 Fireblocks 鉴权，供「Fireblocks Workspace 管理」
 * 列表每行的"测试连接"按钮使用。只读、轻量（只取 1 条 Vault 账户，不分页遍历），不做任何数据
 * 同步/写库——纯粹验证这组已保存的凭证当前是否可用（例如私钥是否过期/被吊销）。
 * 鉴权失败（私钥文件缺失、签名被拒绝等）时直接把原始异常向上抛，由路由层统一转换成
 * { ok:false, error } 结果，不在这里吞掉细节。
 *
 * Tests whether the given workspace's API Key + private key can authenticate against Fireblocks,
 * used by the "test connectivity" button on each row of the "Fireblocks Workspace Management" list.
 * Read-only and lightweight (fetches at most 1 Vault account, no pagination loop), performs no data
 * sync/persistence — purely verifies whether this already-saved credential pair currently works
 * (e.g. whether the private key has expired/been revoked). On auth failure (missing private key
 * file, rejected signature, etc.) the raw exception is rethrown as-is; the route layer converts it
 * into an { ok:false, error } result, so no detail is swallowed here.
 */
async function testConnectivity(workspaceId) {
  const data = await service(workspaceId).get('/v1/vault/accounts_paged?limit=1');
  return { accountCount: (data?.accounts || []).length };
}

module.exports = {
  isConfigured, isKnownWorkspace, getVaultAddress, listVaultAccounts, getTransaction,
  freezeTransaction, unfreezeTransaction, createTransaction, getService, getSupportedAssets,
  getExternalWalletAsset, getInternalWalletAsset, listExternalWallets, listInternalWallets,
  getAssetDetails, testConnectivity,
};
