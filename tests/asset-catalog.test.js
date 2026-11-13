'use strict';
// 公共对照表的整理 / 整份刷新 / 单个资产查询 / 网络类型校验。Fireblocks 与数据库全部 mock，只验证决策逻辑。
// Shaping / full refresh / single-asset lookup / network-type validation of the public lookup tables. Fireblocks
// and the database are fully mocked — only the decision logic is verified.
jest.mock('../src/services/asset-catalog-persistence-service', () => ({
  loadAssets: jest.fn(async () => []), loadBlockchains: jest.fn(async () => []),
  upsertAssets: jest.fn(async () => 0), upsertBlockchains: jest.fn(async () => 0),
  getSyncState: jest.fn(async () => null), markSyncOk: jest.fn(async () => {}), markSyncFailed: jest.fn(async () => {}),
}));
jest.mock('../src/services/fireblocks-client', () => ({ isConfigured: jest.fn(() => true), getService: jest.fn() }));
jest.mock('../src/services/fireblocks-workspace-service', () => ({
  list: jest.fn(), getNetworkType: jest.fn(), updateNetworkType: jest.fn(), add: jest.fn(),
}));

const persist = require('../src/services/asset-catalog-persistence-service');
const fbClient = require('../src/services/fireblocks-client');
const workspaceService = require('../src/services/fireblocks-workspace-service');
const asset = require('../src/services/asset-code-service');

// 与 Fireblocks 真实返回同形的样本 / samples shaped like what Fireblocks really returns
const CHAINS = [
  { id: 'bc-trx', legacyId: 'TRX', displayName: 'TRON', onchain: { protocol: 'TRX' } },
  { id: 'bc-eth', legacyId: 'ETH', displayName: 'Ethereum', onchain: { protocol: 'EVM' } },
  { id: 'bc-base', legacyId: 'BASECHAIN_ETH', displayName: 'Base', onchain: { protocol: 'EVM' } },
  { id: 'bc-opt', legacyId: 'OPT', displayName: 'Optimism', onchain: { protocol: 'EVM' } },
  { id: 'bc-sepolia', legacyId: 'ETH_TEST5', displayName: 'Ethereum Testnet Sepolia', onchain: { protocol: 'EVM', test: true } },
  { id: 'bc-base-test', legacyId: 'BASECHAIN_ETH_TEST5', displayName: 'Base Testnet Sepolia', onchain: { protocol: 'EVM', test: true } },
  { id: 'bc-btc-test', legacyId: 'BTC_TEST', displayName: 'Bitcoin Testnet', onchain: { protocol: 'BTC', test: true } },
];
const A = (legacyId, displaySymbol, blockchainId, extra = {}) => ({
  id: `uuid-${legacyId}`, legacyId, displaySymbol, displayName: `${displaySymbol} name`, blockchainId,
  assetClass: 'FT', metadata: { scope: 'GLOBAL' }, ...extra,
});
const mainnetAssets = [
  A('TRX_USDT_S2UZ', 'USDT', 'bc-trx'), A('USDT_ERC20', 'USDT', 'bc-eth'),
  A('BASECHAIN_ETH', 'ETH', 'bc-base', { assetClass: 'NATIVE' }), A('USDT', 'USDT', 'bc-opt'),
  A('CUSTOM_LOCAL_ABCD', 'CUS', 'bc-eth', { metadata: { scope: 'LOCAL' } }),
  { id: 'fiat', legacyId: 'USD', displaySymbol: 'USD', assetClass: 'FIAT', metadata: { scope: 'GLOBAL' } },   // 法币没有所在链 / fiat has no chain
];
const testnetAssets = [
  A('ETH_TEST5', 'ETH', 'bc-sepolia', { assetClass: 'NATIVE' }),
  A('BTC_TEST', 'tBTC', 'bc-btc-test', { assetClass: 'NATIVE' }),     // Fireblocks 的测试币符号是 tBTC / Fireblocks' own test-coin symbol is tBTC
  A('BASECHAIN_ETH_TEST5', 'ETH', 'bc-base-test', { assetClass: 'NATIVE' }),
];

/** 构造一个按路径返回数据的假 Fireblocks 服务，并记录请求 */
/** Builds a fake Fireblocks service that answers by path and records requests */
function fakeService({ assets, blockchains = CHAINS, singles = {}, missing = [] }) {
  const calls = [];
  return {
    calls,
    get: jest.fn(async (path) => {
      calls.push(path);
      if (path.startsWith('/v1/assets/')) {
        const id = decodeURIComponent(path.slice('/v1/assets/'.length));
        if (missing.includes(id) || !singles[id]) { const e = new Error('404'); e.response = { status: 404, data: { message: 'not found' } }; throw e; }
        return singles[id];
      }
      if (path.startsWith('/v1/blockchains/')) return blockchains.find((b) => b.id === decodeURIComponent(path.slice('/v1/blockchains/'.length)));
      if (path.startsWith('/v1/assets')) return { data: assets, next: null };
      if (path.startsWith('/v1/blockchains')) return { data: blockchains, next: null };
      throw new Error(`unexpected ${path}`);
    }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const n of ['mainnet', 'testnet']) { asset._mem[n].assets = new Map(); asset._mem[n].chains = new Map(); }
  for (const k of Object.keys(asset._stats)) asset._stats[k] = 0;
  fbClient.isConfigured.mockReturnValue(true);
});

describe('shaping Fireblocks data into table rows', () => {
  test('chain code: legacyId as-is, a few aliased, testnet suffix stripped', () => {
    const code = (legacyId, test = false) => asset.chainCodeOf({ legacyId, onchain: { test } });
    expect(code('TRX')).toBe('TRX');
    expect(code('ETH')).toBe('ETH');
    expect(code('BSC')).toBe('BSC');
    expect(code('BASECHAIN_ETH')).toBe('BASE');
    expect(code('OPT')).toBe('OPTIMISM');
    expect(code('ARB')).toBe('ARBITRUM');
    expect(code('ETH_TEST5', true)).toBe('ETH');
    expect(code('ETH_TEST_HOODI', true)).toBe('ETH');
    expect(code('BASECHAIN_ETH_TEST5', true)).toBe('BASE');
    expect(code('XDC_APOTHEM_TESTNET_TEST', true)).toBe('XDC');
  });
  test('an asset row carries the generic code AND the names', () => {
    const chainRow = asset.toChainRow(CHAINS[0]);
    expect(asset.toAssetRow(mainnetAssets[0], chainRow, 'mainnet')).toMatchObject({
      assetId: 'TRX_USDT_S2UZ', currencyCode: 'USDT', assetName: 'USDT name', chainCode: 'TRX', chainName: 'TRON', isNative: false, scope: 'GLOBAL',
    });
  });
  test('testnet natives are mapped to the mainnet code, mainnet rows use the Fireblocks symbol as-is', () => {
    const btcTest = asset.toAssetRow(testnetAssets[1], asset.toChainRow(CHAINS[6]), 'testnet');
    expect(btcTest).toMatchObject({ currencyCode: 'BTC', chainCode: 'BTC' });                 // 不是 tBTC / not tBTC
    expect(asset.toAssetRow(testnetAssets[1], asset.toChainRow(CHAINS[6]), 'mainnet').currencyCode).toBe('tBTC');
  });
});

describe('full refresh (refreshNetwork)', () => {
  test('mainnet: only GLOBAL assets on mainnet chains are written, with names, into the mainnet set', async () => {
    workspaceService.list.mockReturnValue([{ id: 'ws-main', isDefault: false, networkType: 'mainnet' }]);
    const svc = fakeService({ assets: [...mainnetAssets, ...testnetAssets] });
    fbClient.getService.mockReturnValue(svc);

    const res = await asset.refreshNetwork('mainnet');

    expect(res).toMatchObject({ ok: true, workspaceId: 'ws-main', assets: 4 });
    const [, rows, opts] = persist.upsertAssets.mock.calls[0];
    expect(rows.map((r) => r.assetId).sort()).toEqual(['BASECHAIN_ETH', 'TRX_USDT_S2UZ', 'USDT', 'USDT_ERC20']);   // 无 LOCAL / 法币 / 测试网 / no LOCAL, fiat or testnet
    expect(opts).toEqual({ source: 'bulk', workspaceId: 'ws-main' });
    expect(persist.upsertAssets.mock.calls[0][0]).toBe('mainnet');
    expect(persist.upsertBlockchains.mock.calls[0][1].every((c) => !c.isTest)).toBe(true);
    expect(persist.markSyncOk).toHaveBeenCalledWith('mainnet', { workspaceId: 'ws-main', assetCount: 4 });
    expect(asset.convert('TRX_USDT_S2UZ', 'TRX_USDT_S2UZ')).toEqual({ currencyCode: 'USDT', cryptoChain: 'TRX' });
    expect(asset.convert('BASECHAIN_ETH', 'BASECHAIN_ETH')).toEqual({ currencyCode: 'ETH', cryptoChain: 'BASE' });
    expect(asset.convert('USDT', '')).toEqual({ currencyCode: 'USDT', cryptoChain: '' });   // 手填不猜链 / a hand-typed value isn't guessed
  });

  test('a full refresh costs exactly 1 assets page + 1 blockchains page when the lists fit one page', async () => {
    workspaceService.list.mockReturnValue([{ id: 'ws-main', isDefault: false, networkType: 'mainnet' }]);
    fbClient.getService.mockReturnValue(fakeService({ assets: mainnetAssets }));
    await asset.refreshNetwork('mainnet');
    expect(asset._stats).toMatchObject({ assetsPages: 1, blockchainsPages: 1, singleAsset: 0, singleBlockchain: 0, fullRefreshes: 1 });
  });

  test('testnet: testnet natives are normalised to the mainnet code and chain', async () => {
    workspaceService.list.mockReturnValue([{ id: '(default)', isDefault: true, networkType: 'testnet' }]);
    fbClient.getService.mockReturnValue(fakeService({ assets: [...mainnetAssets, ...testnetAssets] }));
    const res = await asset.refreshNetwork('testnet');
    expect(res).toMatchObject({ ok: true, assets: 3 });
    expect(persist.upsertAssets.mock.calls[0][2].workspaceId).toBeUndefined();   // 默认凭证没有 workspaceId / the default credentials have no workspaceId
    expect(asset.convert('BTC_TEST', 'BTC_TEST')).toEqual({ currencyCode: 'BTC', cryptoChain: 'BTC' });
    expect(asset.convert('BASECHAIN_ETH_TEST5', 'BASECHAIN_ETH_TEST5')).toEqual({ currencyCode: 'ETH', cryptoChain: 'BASE' });
  });

  test('a Workspace whose network type is wrong writes nothing and is recorded as a failure, not a success', async () => {
    // 声明是 mainnet，但返回的全是测试网资产 / declared mainnet, but everything returned is testnet
    workspaceService.list.mockReturnValue([{ id: 'ws-wrong', isDefault: false, networkType: 'mainnet' }]);
    fbClient.getService.mockReturnValue(fakeService({ assets: testnetAssets }));
    const res = await asset.refreshNetwork('mainnet');
    expect(res.ok).toBe(false);
    expect(persist.upsertAssets).not.toHaveBeenCalled();
    expect(persist.markSyncOk).not.toHaveBeenCalled();
    expect(persist.markSyncFailed).toHaveBeenCalledWith('mainnet', expect.objectContaining({ workspaceId: 'ws-wrong' }));
  });

  test('tries the next Workspace when the first one is mislabelled, and only records a failure if all fail', async () => {
    // 升级后默认都是 mainnet，其中一个其实是测试网：第一个选错，第二个才对
    // After the upgrade everything defaults to mainnet and one of them is really testnet: the first is wrong, the second right
    workspaceService.list.mockReturnValue([
      { id: 'ws-really-testnet', isDefault: false, networkType: 'mainnet' },
      { id: 'ws-main', isDefault: false, networkType: 'mainnet' },
    ]);
    fbClient.getService.mockImplementation((id) => fakeService({ assets: id === 'ws-main' ? mainnetAssets : testnetAssets }));
    const res = await asset.refreshNetwork('mainnet');
    expect(res).toMatchObject({ ok: true, workspaceId: 'ws-main' });
    expect(persist.markSyncOk).toHaveBeenCalledWith('mainnet', expect.objectContaining({ workspaceId: 'ws-main' }));
    expect(persist.markSyncFailed).not.toHaveBeenCalled();

    jest.clearAllMocks();
    workspaceService.list.mockReturnValue([{ id: 'a', isDefault: false, networkType: 'mainnet' }, { id: 'b', isDefault: false, networkType: 'mainnet' }]);
    fbClient.getService.mockImplementation(() => fakeService({ assets: testnetAssets }));
    const failed = await asset.refreshNetwork('mainnet');
    expect(failed.ok).toBe(false);
    expect(persist.markSyncFailed).toHaveBeenCalledTimes(1);
  });

  test('no Workspace of that network type: skipped, no request', async () => {
    workspaceService.list.mockReturnValue([{ id: 'ws-main', isDefault: false, networkType: 'mainnet' }]);
    const res = await asset.refreshNetwork('testnet');
    expect(res.skipped).toBe('no_workspace');
    expect(fbClient.getService).not.toHaveBeenCalled();
  });
});

describe('weekly refresh decision (syncIfNeeded)', () => {
  const DAY = 24 * 60 * 60 * 1000;
  beforeEach(() => {
    workspaceService.list.mockReturnValue([
      { id: 'ws-main', isDefault: false, networkType: 'mainnet' },
      { id: '(default)', isDefault: true, networkType: 'testnet' },
    ]);
    fbClient.getService.mockImplementation(() => fakeService({ assets: [...mainnetAssets, ...testnetAssets] }));
  });
  test('never refreshed -> refreshes both network types (initial build)', async () => {
    persist.getSyncState.mockResolvedValue(null);
    const res = await asset.syncIfNeeded();
    expect(res.map((r) => r.networkType).sort()).toEqual(['mainnet', 'testnet']);
  });
  test('startup load had failed (empty memory): reloads from the database first and needs no Fireblocks request when fresh', async () => {
    persist.loadAssets.mockImplementation(async (n) => [{ asset_id: `${n}_A`, currency_code: 'X', chain_code: 'Y' }]);
    persist.loadBlockchains.mockResolvedValue([]);
    persist.getSyncState.mockResolvedValue({ last_full_sync_at: new Date(Date.now() - 2 * DAY) });
    expect(await asset.syncIfNeeded()).toEqual([]);
    expect(persist.loadAssets).toHaveBeenCalled();
    expect(fbClient.getService).not.toHaveBeenCalled();
  });
  test('refreshed 2 days ago and the table is loaded -> no request at all', async () => {
    asset._mem.mainnet.assets.set('X', { asset_id: 'X' });
    asset._mem.testnet.assets.set('Y', { asset_id: 'Y' });
    persist.getSyncState.mockResolvedValue({ last_full_sync_at: new Date(Date.now() - 2 * DAY) });
    expect(await asset.syncIfNeeded()).toEqual([]);
    expect(fbClient.getService).not.toHaveBeenCalled();
  });
  test('a recent failure backs off for 24h on the schedule, but a Workspace change (force) retries immediately', async () => {
    const hoursAgo = (h) => new Date(Date.now() - h * 60 * 60 * 1000);
    persist.getSyncState.mockResolvedValue({ last_full_sync_at: null, last_error: 'no assets matched', updated_at: hoursAgo(6) });
    expect(await asset.syncIfNeeded()).toEqual([]);                       // 6 小时前刚失败 → 定时检查跳过 / failed 6h ago -> scheduled check skips
    expect(fbClient.getService).not.toHaveBeenCalled();
    const forced = await asset.syncIfNeeded({ force: true });             // 新增 Workspace / 改网络类型 → 立即重试 / Workspace change -> retries now
    expect(forced).toHaveLength(2);
    jest.clearAllMocks();
    persist.getSyncState.mockResolvedValue({ last_full_sync_at: null, last_error: 'no assets matched', updated_at: hoursAgo(30) });
    expect((await asset.syncIfNeeded()).length).toBe(2);                  // 30 小时前失败 → 退避已过，再试 / failed 30h ago -> back-off over, tries again
  });
  test('refreshed 8 days ago -> refreshes again (weekly)', async () => {
    asset._mem.mainnet.assets.set('X', { asset_id: 'X' });
    asset._mem.testnet.assets.set('Y', { asset_id: 'Y' });
    persist.getSyncState.mockResolvedValue({ last_full_sync_at: new Date(Date.now() - 8 * DAY) });
    const res = await asset.syncIfNeeded();
    expect(res).toHaveLength(2);
  });
});

describe('single-asset lookup (ensureAsset)', () => {
  const single = {
    TRX_USDT_S2UZ: A('TRX_USDT_S2UZ', 'USDT', 'bc-trx'),
    ETH_TEST5: A('ETH_TEST5', 'ETH', 'bc-sepolia', { assetClass: 'NATIVE' }),
    BTC_TEST: A('BTC_TEST', 'tBTC', 'bc-btc-test', { assetClass: 'NATIVE' }),
  };

  test('already in the table: no request at all', async () => {
    workspaceService.getNetworkType.mockReturnValue('mainnet');
    asset._mem.mainnet.assets.set('USDT_ERC20', { asset_id: 'USDT_ERC20' });
    await asset.ensureAsset('USDT_ERC20', 'ws-main');
    expect(fbClient.getService).not.toHaveBeenCalled();
  });

  test('missing: 1 asset request + 1 chain request, and BOTH are stored', async () => {
    workspaceService.getNetworkType.mockReturnValue('mainnet');
    const svc = fakeService({ singles: single });
    fbClient.getService.mockReturnValue(svc);
    await asset.ensureAsset('TRX_USDT_S2UZ', 'ws-main');
    expect(svc.calls).toEqual(['/v1/assets/TRX_USDT_S2UZ', '/v1/blockchains/bc-trx']);
    expect(persist.upsertBlockchains).toHaveBeenCalledWith('mainnet', [expect.objectContaining({ blockchainId: 'bc-trx', chainCode: 'TRX', chainName: 'TRON' })]);
    expect(persist.upsertAssets).toHaveBeenCalledWith('mainnet', [expect.objectContaining({ assetId: 'TRX_USDT_S2UZ', currencyCode: 'USDT', chainCode: 'TRX', chainName: 'TRON' })], { source: 'single', workspaceId: 'ws-main' });
    expect(asset.convert('TRX_USDT_S2UZ', 'TRX_USDT_S2UZ')).toEqual({ currencyCode: 'USDT', cryptoChain: 'TRX' });
  });

  test('the chain is already in the table: only the asset request is made', async () => {
    workspaceService.getNetworkType.mockReturnValue('mainnet');
    asset._mem.mainnet.chains.set('bc-trx', { blockchain_id: 'bc-trx', chain_code: 'TRX', chain_name: 'TRON', is_test: false });
    const svc = fakeService({ singles: single });
    fbClient.getService.mockReturnValue(svc);
    await asset.ensureAsset('TRX_USDT_S2UZ', 'ws-main');
    expect(svc.calls).toEqual(['/v1/assets/TRX_USDT_S2UZ']);
    expect(persist.upsertBlockchains).not.toHaveBeenCalled();
  });

  test('not found (404) is remembered: the second call sends no request', async () => {
    workspaceService.getNetworkType.mockReturnValue('testnet');
    const svc = fakeService({ singles: {} });
    fbClient.getService.mockReturnValue(svc);
    await asset.ensureAsset('NOPE_NOT_REAL_X1', 'ws-test');
    await asset.ensureAsset('NOPE_NOT_REAL_X1', 'ws-test');
    expect(svc.calls).toEqual(['/v1/assets/NOPE_NOT_REAL_X1']);
    expect(persist.upsertAssets).not.toHaveBeenCalled();
  });

  test('chain type disagreeing with the Workspace network type is NOT written', async () => {
    workspaceService.getNetworkType.mockReturnValue('mainnet');   // 声明主网，查到的却是测试网资产 / declared mainnet, found a testnet asset
    fbClient.getService.mockReturnValue(fakeService({ singles: single }));
    await asset.ensureAsset('ETH_TEST5', 'ws-wrong');
    expect(persist.upsertAssets).not.toHaveBeenCalled();
    expect(persist.upsertBlockchains).not.toHaveBeenCalled();
  });

  test('testnet Workspace writes to the testnet set with the mainnet-style code', async () => {
    workspaceService.getNetworkType.mockReturnValue('testnet');
    fbClient.getService.mockReturnValue(fakeService({ singles: single }));
    // 用 BTC_TEST：Fireblocks 的符号是 tBTC，写进测试网表时要映射成 BTC / BTC_TEST: Fireblocks' symbol is tBTC, mapped to BTC when written to the testnet table
    await asset.ensureAsset('BTC_TEST', 'ws-test');
    expect(persist.upsertAssets).toHaveBeenCalledWith('testnet', [expect.objectContaining({ assetId: 'BTC_TEST', currencyCode: 'BTC', chainCode: 'BTC' })], { source: 'single', workspaceId: 'ws-test' });
  });

  test('never throws, even when the database write fails', async () => {
    workspaceService.getNetworkType.mockReturnValue('mainnet');
    fbClient.getService.mockReturnValue(fakeService({ singles: single }));
    persist.upsertAssets.mockRejectedValueOnce(new Error('db down'));
    await expect(asset.ensureAsset('TRX_USDT_S2UZ', 'ws-main')).resolves.toBeUndefined();
  });
});

describe('loading from the database', () => {
  test('rows of both network types are mirrored into memory', async () => {
    persist.loadAssets.mockImplementation(async (n) => [{ asset_id: `${n}_ASSET`, currency_code: 'X', chain_code: 'Y' }]);
    persist.loadBlockchains.mockImplementation(async (n) => [{ blockchain_id: `${n}_bc`, chain_code: 'Y', chain_name: 'Y', is_test: n === 'testnet' }]);
    await asset.loadFromDb();
    expect(asset._mem.mainnet.assets.has('mainnet_ASSET')).toBe(true);
    expect(asset._mem.testnet.assets.has('testnet_ASSET')).toBe(true);
    expect(asset._mem.mainnet.chains.has('mainnet_bc')).toBe(true);
  });
});
