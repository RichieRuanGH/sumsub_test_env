'use strict';
/**
 * 资产代码转换：Fireblocks assetId（USDT_ERC20、TRX_USDT_S2UZ、ETH_TEST5 …）→ 通用币种代码 + 链
 * （USDT + ETH、USDT + TRX、ETH + ETH …）。完整说明见 docs/ASSET_CODE_MAPPING.md。
 * Asset-code conversion: Fireblocks assetId (USDT_ERC20, TRX_USDT_S2UZ, ETH_TEST5 …) -> generic
 * currency code + chain (USDT + ETH, USDT + TRX, ETH + ETH …). Full description in docs/ASSET_CODE_MAPPING_EN.md.
 *
 * ── 为什么要转换 / Why ─────────────────────────────────────────────────────────
 * Sumsub 对 currencyCode / cryptoChain 的规范是通用币种代码和链名，而 Fireblocks webhook 只带内部 assetId。
 * 内部匹配（地址簿、白名单冲突、自动绑定去重）仍然全部使用原始 assetId，只在两个"出口"转换：
 * ① 发给 Sumsub 的请求体；② 邮件里展示。出口通过 modules/src/_shared/asset-resolver.js 的挂钩接入，
 * 本文件在 require 时自动注册。
 * Sumsub expects a generic currency code and chain name for currencyCode / cryptoChain, while Fireblocks
 * webhooks only carry the internal assetId. Internal matching (directory, whitelist conflicts, auto-bind
 * dedup) keeps using the raw assetId; conversion happens only at two exits: (1) request bodies sent to
 * Sumsub; (2) emails. The exits plug in through the hook in modules/src/_shared/asset-resolver.js, which
 * this file registers on require.
 *
 * ── 数据怎么来、存在哪 / Where the data comes from and lives ─────────────────────
 * 两张公共表（数据库，重启不用重拉）：fireblocks_asset_catalog（资产）、fireblocks_blockchain_catalog（链），
 * 各按网络类型 mainnet / testnet 分成两套，**不按 Workspace 分表**。一个 Workspace 属于哪一套，由 Workspace
 * 管理里手动选的"网络类型"字段决定（workspaceService.getNetworkType()），不做 API 探测。
 *   币种 = Fireblocks GET /v1/assets 的 displaySymbol（如 USDT）
 *   链   = Fireblocks GET /v1/blockchains 的 legacyId（如 TRX、ETH、BSC），个别不直观的见 CHAIN_ALIAS
 * 同时保存资产名称（如 Tether USD）和链名称（如 TRON），便于人工核对。
 * Two public tables in the database (a restart doesn't refetch): fireblocks_asset_catalog (assets) and
 * fireblocks_blockchain_catalog (chains), each split into two sets by network type mainnet / testnet,
 * **not split per Workspace**. Which set a Workspace belongs to is decided by the "network type" field picked
 * by hand in Workspace management (workspaceService.getNetworkType()) — no API probing.
 *   currency = displaySymbol of Fireblocks GET /v1/assets (e.g. USDT)
 *   chain    = legacyId of Fireblocks GET /v1/blockchains (e.g. TRX, ETH, BSC); a few unintuitive ones are
 *              swapped in CHAIN_ALIAS
 * The asset name (e.g. Tether USD) and the chain name (e.g. TRON) are stored as well, for human checking.
 *
 * ── 查询顺序与刷新 / Lookup order and refresh ──────────────────────────────────
 *  1. 转换（convert）永远是同步的：只读内存里的镜像（启动时从数据库载入，见 loadFromDb()），不发任何请求。
 *  2. 表里没有某个 assetId 时（ensureAsset，收到 webhook 时调用）：才调 Fireblocks 单个资产接口
 *     （GET /v1/assets/{id} 1 次 + 所需的链 GET /v1/blockchains/{id} 1 次，链的结果也入表，同一条链之后不再请求），
 *     查到后写入对应网络类型的表。查不到（404，例如测试网 Workspace 查主网 id）10 分钟内不重复请求。
 *  3. 整份刷新：不再有"6 小时整份重载"。每周一次（WEEKLY_REFRESH_MS），某个网络类型的表从未刷新过 / 超过一周时，
 *     从该类型的一个 Workspace 分页批量拉取（GET /v1/assets + GET /v1/blockchains，约 3 到 4 次请求）。
 *     首次启动（表是空的）同样走这条路径把表建起来；失败只记日志，下次检查重试。
 *     批量刷新只收 GLOBAL 资产；Workspace 专属的 LOCAL 自定义代币只会在单个资产查询命中时写入。
 *  4. 兜底：表里没有、单个查询也没查到时，用内置的 NATIVE_ASSETS（原生资产）；仍然认不出的 assetId 原样返回
 *     （不会比转换前更差），并打一条 warn 日志（每个 id 只打一次）。
 *  1. convert() is always synchronous: it only reads the in-memory mirror (loaded from the database at startup,
 *     see loadFromDb()) and sends no request.
 *  2. When the table lacks an assetId (ensureAsset, called when a webhook arrives): only then is the Fireblocks
 *     single-asset endpoint called (GET /v1/assets/{id} once + the needed chain GET /v1/blockchains/{id} once;
 *     the chain result is stored too, so the same chain isn't requested again), and the result is written to the
 *     table of the matching network type. A miss (404, e.g. a testnet Workspace asking for a mainnet id) isn't
 *     re-requested for 10 minutes.
 *  3. Full refresh: there is no "reload everything every 6 hours" any more. Once a week (WEEKLY_REFRESH_MS), when
 *     a network type's table was never refreshed / is over a week old, it is bulk-fetched page by page from one
 *     Workspace of that type (GET /v1/assets + GET /v1/blockchains, about 3 to 4 requests). The first start (an
 *     empty table) takes the same path to build the table; failures only log and are retried at the next check.
 *     The bulk refresh only takes GLOBAL assets; Workspace-specific LOCAL custom tokens are written only when a
 *     single-asset lookup hits.
 *  4. Fallback: when neither the table nor the single lookup has it, the built-in NATIVE_ASSETS (native assets)
 *     are used; an assetId that is still unrecognised is returned unchanged (never worse than before the
 *     conversion), with one warn log per id.
 *
 * ── 为什么 convert() 不区分主网/测试网 / Why convert() doesn't distinguish mainnet from testnet ──────
 * 出口处（Sumsub 请求体、邮件）拿不到 Workspace 上下文，而主网和测试网的 assetId 本身不重叠（实测 0 个交集：
 * 主网是 ETH / USDT_ERC20 …，测试网是 ETH_TEST5 / BTC_TEST …），所以直接在两个镜像里按 id 查（先主网后测试网）。
 * 网络类型字段只用来决定"读写哪张表"。
 * The exits (Sumsub request bodies, emails) have no Workspace context, and mainnet and testnet assetIds don't
 * overlap in practice (0 in common when measured: mainnet is ETH / USDT_ERC20 …, testnet is ETH_TEST5 /
 * BTC_TEST …), so an id is simply looked up in both mirrors (mainnet first, then testnet). The network-type
 * field only decides "which table to read/write".
 */
const { setAssetResolver } = require('../../modules/src/_shared/asset-resolver');
const persist = require('./asset-catalog-persistence-service');

const NETWORK_TYPES = ['mainnet', 'testnet'];
const WEEKLY_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;   // 整份刷新的间隔 / full-refresh interval
const SCHEDULER_TICK_MS = 6 * 60 * 60 * 1000;        // 多久检查一次"是否到了该刷新的时候"（检查本身不发请求，只读数据库）/ how often to check "is a refresh due" (the check itself sends no request, it only reads the database)
const FAILURE_BACKOFF_MS = 24 * 60 * 60 * 1000;         // 上次整份刷新失败后，定时检查至少隔多久才再试 / after a failed full refresh, how long the scheduled check waits before trying again
const STARTUP_CHECK_DELAY_MS = 60 * 1000;            // 启动后多久做第一次检查 / how long after startup the first check runs
const MISS_TTL_MS = 10 * 60 * 1000;                  // 单个资产查不到后，多久内不再重复请求 / how long a not-found single asset isn't re-requested

// Fireblocks 原生资产 id → 通用币种代码 + 链名。两个用途：
//  (a) 兜底：数据库公共表还没建好（比如首次启动、Fireblocks 暂时不可用）时，常见原生资产也能正确转换；
//  (b) 测试网写表时的覆盖：测试网资产统一映射到对应主网的代码/链名（ETH_TEST5 → ETH + ETH），而不是 Fireblocks
//      自己的测试币符号（tBTC 之类）。
// Fireblocks native asset id -> generic currency code + chain name. Two uses:
//  (a) Fallback: when the database public tables aren't built yet (e.g. the first start, Fireblocks temporarily
//      unavailable), common native assets still convert correctly;
//  (b) Override when writing testnet rows: testnet assets map to their mainnet counterpart's code/chain
//      (ETH_TEST5 -> ETH + ETH) instead of Fireblocks' own test-coin symbols (tBTC and the like).
const NATIVE_ASSETS = {
  ETH:            { symbol: 'ETH',  chain: 'ETH' },
  ETH_TEST3:      { symbol: 'ETH',  chain: 'ETH' },
  ETH_TEST5:      { symbol: 'ETH',  chain: 'ETH' },
  ETH_TEST6:      { symbol: 'ETH',  chain: 'ETH' },
  ETH_TEST_HOODI: { symbol: 'ETH',  chain: 'ETH' },
  BTC:            { symbol: 'BTC',  chain: 'BTC' },
  BTC_TEST:       { symbol: 'BTC',  chain: 'BTC' },
  TRX:            { symbol: 'TRX',  chain: 'TRX' },
  TRX_TEST:       { symbol: 'TRX',  chain: 'TRX' },
  SOL:            { symbol: 'SOL',  chain: 'SOL' },
  SOL_TEST:       { symbol: 'SOL',  chain: 'SOL' },
  XRP:            { symbol: 'XRP',  chain: 'XRP' },
  XRP_TEST:       { symbol: 'XRP',  chain: 'XRP' },
  BNB_BSC:        { symbol: 'BNB',  chain: 'BSC' },
  BNB_TEST:       { symbol: 'BNB',  chain: 'BSC' },
  MATIC_POLYGON:  { symbol: 'POL',  chain: 'POLYGON' },
  AMOY_POLYGON_TEST:   { symbol: 'POL', chain: 'POLYGON' },
  BASECHAIN_ETH:       { symbol: 'ETH', chain: 'BASE' },
  BASECHAIN_ETH_TEST5: { symbol: 'ETH', chain: 'BASE' },
  LINEA_SEPOLIA_TEST:  { symbol: 'ETH', chain: 'LINEA' },
  'ETH-OPT':      { symbol: 'ETH',  chain: 'OPTIMISM' },
  'ETH-AETH':     { symbol: 'ETH',  chain: 'ARBITRUM' },
};

// Fireblocks 区块链 legacyId 里个别不够直观的，换成通用链名（其余原样使用，如 ETH、TRX、BSC、SOL、BTC）。
// 测试网链先去掉 _TEST* 后缀再查这张表（BASECHAIN_ETH_TEST5 → BASECHAIN_ETH → BASE）。
// A few Fireblocks blockchain legacyIds aren't intuitive and are swapped for the generic chain name (the rest are
// used as-is, e.g. ETH, TRX, BSC, SOL, BTC). A testnet chain first has its _TEST* suffix stripped before this
// table is consulted (BASECHAIN_ETH_TEST5 -> BASECHAIN_ETH -> BASE).
const CHAIN_ALIAS = {
  BASECHAIN_ETH: 'BASE', OPT: 'OPTIMISM', ARB: 'ARBITRUM',
  AMOY_POLYGON: 'POLYGON', LINEA_SEPOLIA: 'LINEA', XDC_APOTHEM: 'XDC', BOTANIX_ETH: 'BOTANIX',
};

// 内存镜像：每个网络类型一份 { assets: Map(assetId → 行), chains: Map(blockchainId → 行) }。启动时从数据库载入。
// In-memory mirror: one { assets: Map(assetId -> row), chains: Map(blockchainId -> row) } per network type.
// Loaded from the database at startup.
const mem = Object.fromEntries(NETWORK_TYPES.map((n) => [n, { assets: new Map(), chains: new Map() }]));
const missChecked = new Map();   // assetId -> 上次单个查询没找到的时间戳 / timestamp of the last single lookup that found nothing
const inflight = new Map();      // 去重并发的整份刷新 / de-duplicates concurrent full refreshes
const warned = new Set();

// Fireblocks API 调用次数统计（进程内累计，GET /api/fireblocks/asset-catalog/status 可查）——用来核对"查询次数"。
// Fireblocks API call counters (cumulative in-process, visible at GET /api/fireblocks/asset-catalog/status) —
// for checking the "number of queries".
const stats = { assetsPages: 0, blockchainsPages: 0, singleAsset: 0, singleBlockchain: 0, fullRefreshes: 0 };

// ── 纯函数：把 Fireblocks 的原始数据整理成表里的行 / Pure functions: shape raw Fireblocks data into table rows ──

/** 通用链代码：Fireblocks 区块链 legacyId（测试网先去 _TEST* 后缀），个别经 CHAIN_ALIAS 换名 */
/** Generic chain code: the Fireblocks blockchain legacyId (a testnet first loses its _TEST* suffix), a few swapped via CHAIN_ALIAS */
function chainCodeOf(blockchain) {
  const raw = String(blockchain.legacyId || '');
  const base = blockchain.onchain?.test ? raw.replace(/_TEST.*$/, '') : raw;
  return CHAIN_ALIAS[base] || base;
}

/** GET /v1/blockchains 的一条 → 链表的行 */
/** One GET /v1/blockchains entry -> a chain-table row */
function toChainRow(blockchain) {
  return {
    blockchainId: blockchain.id,
    chainCode: chainCodeOf(blockchain),
    chainName: blockchain.displayName || null,
    legacyId: blockchain.legacyId || null,
    isTest: !!blockchain.onchain?.test,
  };
}

/**
 * GET /v1/assets 的一条 + 它所在的链行 → 资产表的行。资产没有符号 / 没有 legacyId 时返回 null。
 * 测试网的原生资产优先用 NATIVE_ASSETS（映射到主网代码）。
 * One GET /v1/assets entry + the chain row it lives on -> an asset-table row. Returns null when the asset has no
 * symbol / no legacyId. A testnet native asset prefers NATIVE_ASSETS (mapped to the mainnet code).
 */
function toAssetRow(asset, chainRow, networkType) {
  const assetId = asset?.legacyId;
  const symbol = asset?.displaySymbol || asset?.onchain?.symbol;
  if (!assetId || !chainRow) return null;
  const override = networkType === 'testnet' ? NATIVE_ASSETS[assetId] : null;
  const currencyCode = override?.symbol || symbol;
  if (!currencyCode) return null;
  return {
    assetId,
    currencyCode,
    assetName: asset.displayName || asset.onchain?.name || null,
    chainCode: override?.chain || chainRow.chainCode,
    chainName: chainRow.chainName,
    blockchainId: chainRow.blockchainId,
    isNative: asset.assetClass === 'NATIVE',
    scope: asset.metadata?.scope || null,
  };
}

/** 链行的 isTest 必须和 Workspace 的网络类型一致：主网表只收主网链，测试网表只收测试网链 */
/** A chain row's isTest must agree with the Workspace's network type: the mainnet table only takes mainnet chains, the testnet table only testnet chains */
const chainMatches = (chainRow, networkType) => !!chainRow && chainRow.isTest === (networkType === 'testnet');

// ── 内存镜像读写 / In-memory mirror access ──

function putAssetsInMemory(networkType, rows) {
  for (const r of rows) mem[networkType].assets.set(r.assetId, {
    asset_id: r.assetId, currency_code: r.currencyCode, asset_name: r.assetName, chain_code: r.chainCode,
    chain_name: r.chainName, blockchain_id: r.blockchainId, is_native: r.isNative, scope: r.scope,
  });
}
function putChainsInMemory(networkType, rows) {
  for (const r of rows) mem[networkType].chains.set(r.blockchainId, {
    blockchain_id: r.blockchainId, chain_code: r.chainCode, chain_name: r.chainName, is_test: r.isTest,
  });
}

/** 启动时把两张公共表载入内存。数据库不可用时抛错，由调用方（index.js 的 retryOnStartup）重试 */
/** Loads the two public tables into memory at startup. Throws when the database is unavailable, for the caller (index.js's retryOnStartup) to retry */
async function loadFromDb() {
  for (const n of NETWORK_TYPES) {
    const [assets, chains] = await Promise.all([persist.loadAssets(n), persist.loadBlockchains(n)]);
    mem[n].assets = new Map(assets.map((r) => [r.asset_id, r]));
    mem[n].chains = new Map(chains.map((r) => [r.blockchain_id, r]));
  }
  console.log(`[AssetCode] 已从数据库载入公共表 (mainnet 资产 ${mem.mainnet.assets.size}/链 ${mem.mainnet.chains.size}, testnet 资产 ${mem.testnet.assets.size}/链 ${mem.testnet.chains.size})`);
}

/**
 * 单个 assetId 的转换结果：先主网表、再测试网表、再内置原生资产表；都没有返回 null。
 * 返回 { symbol, chain, native }。
 * Conversion result for a single assetId: the mainnet table first, then the testnet table, then the built-in
 * native-asset table; null when none has it. Returns { symbol, chain, native }.
 */
function lookup(assetId) {
  if (!assetId) return null;
  const id = String(assetId);
  for (const n of NETWORK_TYPES) {
    const row = mem[n].assets.get(id);
    if (row) return { symbol: row.currency_code, chain: row.chain_code, native: !!row.is_native };
  }
  const nat = NATIVE_ASSETS[id];
  return nat ? { symbol: nat.symbol, chain: nat.chain, native: true } : null;
}

/** 用户显式给的链是否像通用链代码（无下划线/空格），例如 ETH、TRX；ETH_TEST5、Test Ether 这类不算 */
/** Whether an explicitly supplied chain looks like a generic chain code (no underscore/space), e.g. ETH, TRX; things like ETH_TEST5 or "Test Ether" don't count */
function isGenericChain(chain, currencyCode) {
  return !!chain && chain !== currencyCode && /^[A-Za-z0-9-]+$/.test(chain) && !chain.includes('_');
}

/**
 * 同步转换（出口处调用）。规则：
 *  - 认不出的 currencyCode：原样返回（手填的 "USDT"+"TRX" 之类不受影响）
 *  - 复合 assetId（USDT_ERC20、TRX_USDT_S2UZ、ETH_TEST5：币种 ≠ id）：币种和链都用转换结果
 *  - 普通代码（id 本身就是币种，如 USDC、ETH）：币种不变；用户显式填了通用链就保留，
 *    链等于币种本身（webhook 路径把 assetId 同时填进两个字段）、或原生资产链为空时，才用转换出的链；
 *    非原生的普通代码（手填 "USDT"）链为空时保持为空，不替用户猜链
 * Synchronous conversion (called at the exits). Rules:
 *  - Unrecognised currencyCode: returned unchanged (hand-typed "USDT"+"TRX" etc. are unaffected)
 *  - Compound assetId (USDT_ERC20, TRX_USDT_S2UZ, ETH_TEST5: currency != id): both currency and chain come
 *    from the conversion
 *  - Plain code (the id is itself the currency, e.g. USDC, ETH): currency unchanged; an explicitly supplied
 *    generic chain is kept, and the converted chain is used only when the chain equals the currency itself
 *    (the webhook path fills the assetId into both fields) or is empty for a native asset; a non-native plain
 *    code (a hand-typed "USDT") with an empty chain stays empty — we don't guess the user's chain
 */
function convert(currencyCode, cryptoChain) {
  const info = lookup(currencyCode);
  if (!info) {
    if (currencyCode && String(currencyCode).includes('_') && !warned.has(currencyCode)) {
      warned.add(currencyCode);
      console.warn(`[AssetCode] 无法识别的 assetId "${currencyCode}"，按原值提交/展示（公共表和单个资产查询都没有它）`);
    }
    return { currencyCode, cryptoChain };
  }
  const compound = info.symbol !== currencyCode;
  if (compound) return { currencyCode: info.symbol, cryptoChain: info.chain || info.symbol };
  if (isGenericChain(cryptoChain, currencyCode)) return { currencyCode, cryptoChain };
  if (cryptoChain === currencyCode || (!cryptoChain && info.native)) {
    return { currencyCode, cryptoChain: info.chain || cryptoChain };
  }
  return { currencyCode, cryptoChain };
}

/** 邮件/页面展示用：币种 + 链，如 "USDT · ETH" */
/** For emails/pages: currency + chain, e.g. "USDT · ETH" */
function display(currencyCode, cryptoChain) {
  const r = convert(currencyCode, cryptoChain);
  return [r.currencyCode, r.cryptoChain].filter(Boolean).join(' · ');
}

// ── Fireblocks API 访问 / Fireblocks API access ──

/** 分页拉取一个列表接口（Fireblocks 新版 Assets API 用 pageCursor / next 翻页），按路径累计调用次数 */
/** Pages through a list endpoint (the new Fireblocks Assets API uses pageCursor / next), counting calls per path */
async function fetchAllPages(svc, path, counter) {
  const out = [];
  let cursor = null;
  for (let i = 0; i < 40; i++) {
    const d = await svc.get(cursor ? `${path}?pageCursor=${encodeURIComponent(cursor)}` : path);
    stats[counter]++;
    out.push(...(d?.data || []));
    cursor = d?.next;
    if (!cursor) break;
  }
  return out;
}

/**
 * 列出属于该网络类型、且配置了 Fireblocks 凭证的全部 Workspace，用来做整份刷新（按顺序逐个尝试，见 refreshNetwork）。
 * 返回 [{ workspaceId }]（默认凭证的 workspaceId 为 undefined），可能为空数组。
 * Lists every Workspace of this network type with Fireblocks credentials configured, to run a full refresh with (tried one
 * by one in order, see refreshNetwork). Returns [{ workspaceId }] (undefined workspaceId for the default credentials), possibly empty.
 */
function pickWorkspaces(networkType) {
  const fbClient = require('./fireblocks-client');
  const workspaceService = require('./fireblocks-workspace-service');
  const out = [];
  for (const w of workspaceService.list()) {
    if (w.networkType !== networkType) continue;
    const id = w.isDefault ? undefined : w.id;
    if (fbClient.isConfigured(id)) out.push({ workspaceId: id });
  }
  return out;
}

/**
 * 整份刷新某个网络类型的两张公共表（约 3 到 4 次请求）。只收 GLOBAL 资产，且链类型必须与网络类型一致。
 * 一条都没写进去视为失败（多半是 Workspace 的网络类型选错了），不记为"刷新成功"。绝不抛错。
 * Full refresh of one network type's two public tables (about 3 to 4 requests). Only GLOBAL assets are taken, and
 * the chain type must agree with the network type. Writing nothing counts as a failure (most likely the
 * Workspace's network type was picked wrongly) and isn't recorded as "refreshed". Never throws.
 */
async function refreshNetwork(networkType, reason = 'scheduled') {
  if (inflight.has(networkType)) return inflight.get(networkType);
  const p = (async () => {
    const candidates = pickWorkspaces(networkType);
    if (!candidates.length) {
      console.warn(`[AssetCode] ${networkType} 没有可用的 Workspace（网络类型选对且已配置凭证），跳过整份刷新`);
      return { networkType, skipped: 'no_workspace' };
    }
    // 逐个 Workspace 尝试，第一个成功就停：已有 Workspace 升级后网络类型默认都是 mainnet，其中可能混着实际是测试网、
    // 还没来得及改的——只试第一个的话，它一旦选错整次刷新就白白失败；逐个试则只要有一个真的属于该类型就能建表。
    // Tries the Workspaces one by one and stops at the first success: after the upgrade every existing Workspace defaults to
    // mainnet, and some of them may in fact be testnet ones not yet corrected — trying only the first would waste the whole
    // refresh the moment it is wrong, while trying them in turn builds the table as long as one genuinely belongs to the type.
    let lastFailure = null;
    for (const { workspaceId } of candidates) {
      try {
        const svc = require('./fireblocks-client').getService(workspaceId);
        const [assets, blockchains] = await Promise.all([
          fetchAllPages(svc, '/v1/assets', 'assetsPages'),
          fetchAllPages(svc, '/v1/blockchains', 'blockchainsPages'),
        ]);
        stats.fullRefreshes++;
        const chainRows = blockchains.map(toChainRow).filter((c) => chainMatches(c, networkType));
        const chainById = new Map(chainRows.map((c) => [c.blockchainId, c]));
        const assetRows = [];
        for (const a of assets) {
          if (a.metadata?.scope === 'LOCAL') continue;                  // 专属代币不进批量表 / custom tokens stay out of the bulk table
          const row = toAssetRow(a, chainById.get(a.blockchainId), networkType);
          if (row) assetRows.push(row);
        }
        if (!assetRows.length) {
          throw new Error(`没有任何资产写入：Workspace ${workspaceId || '(default)'} 返回 ${assets.length} 个资产，但没有一个落在 ${networkType} 链上——请检查它的网络类型是否选对`);
        }
        await persist.upsertBlockchains(networkType, chainRows);
        await persist.upsertAssets(networkType, assetRows, { source: 'bulk', workspaceId });
        await persist.markSyncOk(networkType, { workspaceId, assetCount: assetRows.length });
        putChainsInMemory(networkType, chainRows);
        putAssetsInMemory(networkType, assetRows);
        console.log(`[AssetCode] ${networkType} 整份刷新完成 (原因=${reason}, workspace=${workspaceId || '(default)'}, 资产 ${assetRows.length}/${assets.length}, 链 ${chainRows.length}/${blockchains.length}, 本进程累计 API 请求: ${JSON.stringify(stats)})`);
        return { networkType, ok: true, workspaceId, assets: assetRows.length, chains: chainRows.length };
      } catch (e) {
        const msg = e?.response?.data?.message || e.message;
        console.warn(`[AssetCode] ${networkType} 整份刷新失败 (workspace=${workspaceId || '(default)'})${candidates.length > 1 ? '，尝试下一个 Workspace' : ''}:`, msg);
        lastFailure = { workspaceId, error: msg };
      }
    }
    try { await persist.markSyncFailed(networkType, lastFailure); } catch { /* 记录失败原因本身出错不要再抛 / failing to record the failure must not throw again */ }
    return { networkType, ok: false, error: lastFailure.error };
  })().finally(() => inflight.delete(networkType));
  inflight.set(networkType, p);
  return p;
}

/**
 * 检查每个网络类型是否"该整份刷新了"（从未刷新过 / 超过一周 / 内存里是空的），该刷新的才去请求。
 * 检查本身只读数据库，不发 Fireblocks 请求。Workspace 管理里新增或改了网络类型后也会调用一次，
 * 让首次出现的网络类型马上把表建起来（这两处传 force: true，跳过失败退避）。绝不抛错。
 * Checks whether each network type is "due for a full refresh" (never refreshed / over a week old / empty in
 * memory) and only requests for the ones that are. The check itself only reads the database and sends no
 * Fireblocks request. Also called once after a Workspace is added or its network type changes, so a network
 * type that shows up for the first time builds its table right away. Never throws.
 */
async function syncIfNeeded({ force = false } = {}) {
  const results = [];
  // 启动时载入失败（比如 EC2 上迁移 048 还没跑完）会让内存镜像一直是空的：这里先补载一次，成功了就不用重拉 Fireblocks
  // If the startup load failed (e.g. on EC2 migration 048 hadn't finished yet) the in-memory mirror would stay empty: reload once
  // here first — when that succeeds, there's no need to refetch from Fireblocks
  if (NETWORK_TYPES.every((n) => mem[n].assets.size === 0)) await loadFromDb().catch(() => {});
  for (const n of NETWORK_TYPES) {
    try {
      const state = await persist.getSyncState(n);
      const age = state?.last_full_sync_at ? Date.now() - new Date(state.last_full_sync_at).getTime() : Infinity;
      if (age < WEEKLY_REFRESH_MS && mem[n].assets.size > 0) continue;
      // 失败退避：上次整份刷新失败（比如这个网络类型的 Workspace 其实选错了）后 24 小时内，定时检查不再重试，避免每个检查周期都
      // 白白发几次请求并刷一条警告。新增 Workspace / 修改网络类型会传 force 立即重试——那正是可能把问题修好的时刻。
      // Failure back-off: for 24 hours after a failed full refresh (e.g. a Workspace of this network type was picked wrongly) the
      // scheduled check doesn't retry, sparing a few pointless requests and one warning per check cycle. Adding a Workspace /
      // changing a network type passes force to retry immediately — exactly the moment that may have fixed the problem.
      if (!force && state?.last_error && state.updated_at && Date.now() - new Date(state.updated_at).getTime() < FAILURE_BACKOFF_MS) continue;
      if (!pickWorkspaces(n).length) continue;   // 这个网络类型还没有 Workspace：不是错，等有了再说 / no Workspace of this type yet: not an error, wait until there is one
      results.push(await refreshNetwork(n, state?.last_full_sync_at ? 'weekly' : 'initial'));
    } catch (e) {
      console.warn(`[AssetCode] ${n} 刷新检查失败:`, e.message);
    }
  }
  return results;
}

let schedulerTimer = null;
/**
 * 启动每周刷新的检查定时器：启动后 STARTUP_CHECK_DELAY_MS 做第一次检查，之后每 SCHEDULER_TICK_MS 检查一次。重复调用只生效一次。
 * 第一次检查延后，是因为 EC2 先启动新应用、再跑数据库迁移，立刻检查可能碰上表还没建好。
 * Starts the weekly-refresh check timer: the first check runs STARTUP_CHECK_DELAY_MS after startup, then every
 * SCHEDULER_TICK_MS. Repeated calls take effect only once. The first check is delayed because EC2 starts the new app first
 * and runs the database migrations afterwards, so checking immediately could hit tables that aren't built yet.
 */
function startRefreshScheduler() {
  if (schedulerTimer) return;
  const first = setTimeout(() => syncIfNeeded().catch(() => {}), STARTUP_CHECK_DELAY_MS);
  if (first.unref) first.unref();
  schedulerTimer = setInterval(() => syncIfNeeded().catch(() => {}), SCHEDULER_TICK_MS);
  if (schedulerTimer.unref) schedulerTimer.unref();
}

/**
 * 公共表里没有某个 assetId 时（收到 webhook 时调用）：单独查一次 GET /v1/assets/{id}，再按需查一次所在链
 * GET /v1/blockchains/{id}（链表里已经有就不查），把结果写入该 Workspace 网络类型对应的表。
 * 查不到（404，测试网 Workspace 查主网 id 的常态）记一次未命中，10 分钟内不再重复请求；
 * 链类型与 Workspace 的网络类型不一致时不写表并打 warn（多半是网络类型选错了）。绝不抛错。
 * When the public table lacks an assetId (called when a webhook arrives): looks up GET /v1/assets/{id} once, then
 * its chain GET /v1/blockchains/{id} once if needed (not when the chain table already has it), and writes the
 * result to the table matching the Workspace's network type. A miss (404, the norm for a testnet Workspace asking
 * for a mainnet id) is remembered for 10 minutes and not re-requested; when the chain type disagrees with the
 * Workspace's network type nothing is written and a warn is logged (most likely the network type was picked
 * wrongly). Never throws.
 */
async function ensureAsset(assetId, workspaceId) {
  try {
    if (!assetId) return;
    const workspaceService = require('./fireblocks-workspace-service');
    const networkType = workspaceService.getNetworkType(workspaceId);
    if (mem[networkType].assets.has(assetId)) return;
    if (Date.now() - (missChecked.get(assetId) || 0) < MISS_TTL_MS) return;
    missChecked.set(assetId, Date.now());

    const fbClient = require('./fireblocks-client');
    if (!fbClient.isConfigured(workspaceId)) return;
    const svc = fbClient.getService(workspaceId);

    let asset;
    try {
      asset = await svc.get(`/v1/assets/${encodeURIComponent(assetId)}`);
      stats.singleAsset++;
    } catch (e) {
      stats.singleAsset++;
      if (e?.response?.status !== 404) console.warn(`[AssetCode] 单个资产查询失败 asset=${assetId}:`, e?.response?.data?.message || e.message);
      return;
    }
    if (!asset?.blockchainId) return;   // 法币等没有所在链的资产 / assets with no chain, such as fiat

    let chainRow = mem[networkType].chains.get(asset.blockchainId);
    if (chainRow) {
      chainRow = { blockchainId: chainRow.blockchain_id, chainCode: chainRow.chain_code, chainName: chainRow.chain_name, isTest: chainRow.is_test };
    } else {
      const bc = await svc.get(`/v1/blockchains/${encodeURIComponent(asset.blockchainId)}`);
      stats.singleBlockchain++;
      chainRow = toChainRow(bc);
      if (chainMatches(chainRow, networkType)) {
        await persist.upsertBlockchains(networkType, [chainRow]);
        putChainsInMemory(networkType, [chainRow]);
      }
    }
    if (!chainMatches(chainRow, networkType)) {
      console.warn(`[AssetCode] 资产 ${assetId} 在${chainRow.isTest ? '测试网' : '主网'}链 ${chainRow.chainCode} 上，但 Workspace ${workspaceId || '(default)'} 的网络类型是 ${networkType}——未写入公共表，请检查该 Workspace 的网络类型是否选对`);
      return;
    }
    const row = toAssetRow(asset, chainRow, networkType);
    if (!row) return;
    await persist.upsertAssets(networkType, [row], { source: 'single', workspaceId });
    putAssetsInMemory(networkType, [row]);
    missChecked.delete(assetId);
    console.log(`[AssetCode] 单个资产查询并入 ${networkType} 表: ${assetId} -> ${row.currencyCode} / ${row.chainCode} (scope=${row.scope || '-'})`);
  } catch (e) {
    console.warn(`[AssetCode] ensureAsset 失败 asset=${assetId}:`, e?.response?.data?.message || e.message);
  }
}

/** 公共表现状 + 累计 API 请求次数，供 GET /api/fireblocks/asset-catalog/status 展示 */
/** Public-table status + cumulative API call counts, for GET /api/fireblocks/asset-catalog/status */
async function getStatus() {
  const out = { stats: { ...stats }, networks: {} };
  for (const n of NETWORK_TYPES) {
    const state = await persist.getSyncState(n).catch(() => null);
    out.networks[n] = {
      assetsInMemory: mem[n].assets.size,
      chainsInMemory: mem[n].chains.size,
      lastFullSyncAt: state?.last_full_sync_at || null,
      lastSyncWorkspaceId: state?.workspace_id || null,
      lastSyncAssetCount: state?.asset_count ?? null,
      lastError: state?.last_error || null,
    };
  }
  return out;
}

setAssetResolver(convert);

module.exports = {
  convert, display, lookup,
  loadFromDb, ensureAsset, refreshNetwork, syncIfNeeded, startRefreshScheduler, getStatus,
  // 供测试 / for tests
  NATIVE_ASSETS, CHAIN_ALIAS, chainCodeOf, toChainRow, toAssetRow, _mem: mem, _stats: stats,
};
