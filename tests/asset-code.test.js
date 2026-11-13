'use strict';
// 转换规则 + 各个出口（Sumsub 请求体 / 邮件）。对照表数据直接灌进内存镜像，与数据库里真实的行同形。
// Conversion rules + the exits (Sumsub request bodies / emails). The lookup-table data is fed straight into the
// in-memory mirror, in the same shape as the real database rows.
const asset = require('../src/services/asset-code-service');
const { resolveAsset } = require('../modules/src/_shared/asset-resolver');
const { TravelRuleService } = require('../modules/src/travel-rule/travel-rule.service');
const { NotificationService } = require('../modules/src/notification/notification.service');
const direct = require('../src/services/direct-submission-service');

const row = (asset_id, currency_code, chain_code, is_native = false) =>
  ({ asset_id, currency_code, asset_name: currency_code, chain_code, chain_name: chain_code, blockchain_id: 'bc', is_native, scope: 'GLOBAL' });

beforeAll(() => {
  for (const r of [
    row('USDT_ERC20', 'USDT', 'ETH'), row('TRX_USDT_S2UZ', 'USDT', 'TRX'), row('AUDU_B6QT1TZK_DP2X', 'AUDU', 'ETH'),
    row('USDC', 'USDC', 'ETH'), row('SOL_USDC_PTHX', 'USDC', 'SOL'), row('USDT', 'USDT', 'OPTIMISM'),
    row('MATIC_POLYGON', 'POL', 'POLYGON', true), row('BASECHAIN_ETH', 'ETH', 'BASE', true),
    row('ETH', 'ETH', 'ETH', true), row('XDC', 'XDC', 'XDC', true), row('QQQ_WEIRD_NAME_ABCD', 'QQQ', 'BSC'),
  ]) asset._mem.mainnet.assets.set(r.asset_id, r);
  for (const r of [
    row('ETH_TEST5', 'ETH', 'ETH', true), row('BTC_TEST', 'BTC', 'BTC', true), row('USDC_ETH_TEST5_0GER', 'USDC', 'ETH'),
    row('BASECHAIN_ETH_TEST5', 'ETH', 'BASE', true), row('AMOY_POLYGON_TEST', 'POL', 'POLYGON', true),
  ]) asset._mem.testnet.assets.set(r.asset_id, r);
});

describe('convert() — webhook path (chain === assetId)', () => {
  const c = (id) => asset.convert(id, id);
  test.each([
    ['USDT_ERC20', 'USDT', 'ETH'],
    ['TRX_USDT_S2UZ', 'USDT', 'TRX'],
    ['AUDU_B6QT1TZK_DP2X', 'AUDU', 'ETH'],
    ['SOL_USDC_PTHX', 'USDC', 'SOL'],
    ['USDC_ETH_TEST5_0GER', 'USDC', 'ETH'],
    ['MATIC_POLYGON', 'POL', 'POLYGON'],
    ['ETH_TEST5', 'ETH', 'ETH'],
    ['BTC_TEST', 'BTC', 'BTC'],
    ['BASECHAIN_ETH', 'ETH', 'BASE'],
    ['BASECHAIN_ETH_TEST5', 'ETH', 'BASE'],
    ['AMOY_POLYGON_TEST', 'POL', 'POLYGON'],
    ['ETH', 'ETH', 'ETH'],
    ['XDC', 'XDC', 'XDC'],
    ['USDC', 'USDC', 'ETH'],
    ['QQQ_WEIRD_NAME_ABCD', 'QQQ', 'BSC'],   // 命名规则永远解析不了的 id，靠表照样能转 / an id no naming rule could ever parse still converts through the table
  ])('%s -> %s on %s', (id, cur, chain) => {
    expect(c(id)).toEqual({ currencyCode: cur, cryptoChain: chain });
  });
});

describe('convert() — manual / stored values', () => {
  test('directory-style entry (assetId + resolved native chain) is normalised', () => {
    expect(asset.convert('USDT_ERC20', 'ETH')).toEqual({ currencyCode: 'USDT', cryptoChain: 'ETH' });
    expect(asset.convert('ETH_TEST5', 'Test Ether')).toEqual({ currencyCode: 'ETH', cryptoChain: 'ETH' });
    expect(asset.convert('TRX_USDT_S2UZ', 'TRON')).toEqual({ currencyCode: 'USDT', cryptoChain: 'TRX' });
  });
  test('hand-typed generic values are untouched, never guessed', () => {
    expect(asset.convert('USDT', 'TRX')).toEqual({ currencyCode: 'USDT', cryptoChain: 'TRX' });
    expect(asset.convert('USDT', '')).toEqual({ currencyCode: 'USDT', cryptoChain: '' });
    expect(asset.convert('USDT', undefined)).toEqual({ currencyCode: 'USDT', cryptoChain: undefined });
    expect(asset.convert('USDT', 'ERC20')).toEqual({ currencyCode: 'USDT', cryptoChain: 'ERC20' });
    expect(asset.convert('ABC', 'XYZ')).toEqual({ currencyCode: 'ABC', cryptoChain: 'XYZ' });
  });
  test('native asset with an empty chain gets its own chain', () => {
    expect(asset.convert('ETH', '')).toEqual({ currencyCode: 'ETH', cryptoChain: 'ETH' });
    expect(asset.convert('BTC', undefined)).toEqual({ currencyCode: 'BTC', cryptoChain: 'BTC' });   // BTC 只在内置原生表里 / BTC is only in the built-in native table
  });
  test('unknown compound id passes through unchanged', () => {
    expect(asset.convert('ZZZ_UNKNOWN_QQQQ', 'ZZZ_UNKNOWN_QQQQ')).toEqual({ currencyCode: 'ZZZ_UNKNOWN_QQQQ', cryptoChain: 'ZZZ_UNKNOWN_QQQQ' });
  });
  test('idempotent: converting an already-converted pair changes nothing', () => {
    const once = asset.convert('USDT_ERC20', 'USDT_ERC20');
    expect(asset.convert(once.currencyCode, once.cryptoChain)).toEqual(once);
  });
  test('the hook is registered, so modules convert too', () => {
    expect(resolveAsset('USDT_ERC20', 'USDT_ERC20')).toEqual({ currencyCode: 'USDT', cryptoChain: 'ETH' });
  });
});

describe('convert() — table lookup order and fallback', () => {
  test('a mainnet-table row wins over the testnet table, which wins over the built-in native table', () => {
    asset._mem.mainnet.assets.set('SHARED_ID', row('SHARED_ID', 'MAIN', 'M'));
    asset._mem.testnet.assets.set('SHARED_ID', row('SHARED_ID', 'TEST', 'T'));
    expect(asset.lookup('SHARED_ID').symbol).toBe('MAIN');
    asset._mem.mainnet.assets.delete('SHARED_ID');
    expect(asset.lookup('SHARED_ID').symbol).toBe('TEST');
    asset._mem.testnet.assets.delete('SHARED_ID');
    expect(asset.lookup('SHARED_ID')).toBeNull();
  });
  test('with empty tables the built-in native table still converts common native assets', () => {
    const saved = [asset._mem.mainnet.assets, asset._mem.testnet.assets];
    asset._mem.mainnet.assets = new Map(); asset._mem.testnet.assets = new Map();
    try {
      expect(asset.convert('ETH_TEST5', 'ETH_TEST5')).toEqual({ currencyCode: 'ETH', cryptoChain: 'ETH' });
      expect(asset.convert('BNB_BSC', 'BNB_BSC')).toEqual({ currencyCode: 'BNB', cryptoChain: 'BSC' });
      // 表是空的、又不是原生资产：原样通过，不乱猜 / empty tables and not a native asset: passes through, no guessing
      expect(asset.convert('USDT_ERC20', 'USDT_ERC20')).toEqual({ currencyCode: 'USDT_ERC20', cryptoChain: 'USDT_ERC20' });
    } finally {
      [asset._mem.mainnet.assets, asset._mem.testnet.assets] = saved;
    }
  });
});

describe('Sumsub request bodies carry generic codes', () => {
  let posted;
  const sumsub = { post: async (path, body) => { posted = { path, body }; return {}; } };
  const svc = new TravelRuleService({ sumsub });
  const txnInfo = (extra = {}) => ({
    txnId: 'fb1', amount: 1, fromWallet: '0xa', toWallet: '0xb', userId: 'u1', txHash: '0xhash',
    currencyCode: 'USDT_ERC20', cryptoChain: 'USDT_ERC20', direction: 'out', ...extra,
  });
  const applicant = { type: 'individual', firstName: 'A', lastName: 'B' };
  const profile = { counterparty_type: 'individual', counterparty_info: { firstName: 'C', lastName: 'D' } };

  test('outbound branch 1', async () => {
    await svc.submitTravelRuleAutomated(applicant, txnInfo(), profile, 'sandbox');
    expect(posted.body.info.currencyCode).toBe('USDT');
    expect(posted.body.info.cryptoParams.cryptoChain).toBe('ETH');
  });
  test('outbound branch 2 (WebSDK)', async () => {
    await svc.initWebSDKToken('u1', txnInfo(), 'sandbox');
    expect(posted.body.txnInfo.currencyCode).toBe('USDT');
    expect(posted.body.txnInfo.cryptoChain).toBe('ETH');
  });
  test('inbound After Deposit', async () => {
    await svc.createInboundTravelRule(applicant, txnInfo({ direction: 'in' }), 'sandbox');
    expect(posted.body.info.currencyCode).toBe('USDT');
    expect(posted.body.info.cryptoParams.cryptoChain).toBe('ETH');
  });
  test('inbound WebSDK fallback', async () => {
    await svc.initInboundWebSDK(txnInfo({ direction: 'in' }), 'sandbox');
    expect(posted.body.txnInfo.currencyCode).toBe('USDT');
    expect(posted.body.txnInfo.cryptoChain).toBe('ETH');
  });
  test('TRX_USDT_S2UZ is submitted as USDT on TRX', async () => {
    await svc.submitTravelRuleAutomated(applicant, txnInfo({ currencyCode: 'TRX_USDT_S2UZ', cryptoChain: 'TRX_USDT_S2UZ' }), profile, 'sandbox');
    expect(posted.body.info.currencyCode).toBe('USDT');
    expect(posted.body.info.cryptoParams.cryptoChain).toBe('TRX');
  });
  test('wallet address book import', async () => {
    await svc.importWalletAddresses([{ walletAddress: '0xa', asset: 'USDT_ERC20', chain: 'USDT_ERC20' }], 'sandbox');
    expect(posted.body[0]).toMatchObject({ asset: 'USDT', chain: 'ETH' });
  });
  test('direct submission body', () => {
    const body = direct.buildRequestBody({
      txnId: 't', direction: 'out', amount: 1, currencyCode: 'TRX_USDT_S2UZ', cryptoChain: 'TRON',
      applicant: { type: 'individual', firstName: 'A', lastName: 'B', externalUserId: 'x', accountId: '0xa' },
      counterparty: { type: 'individual', firstName: 'C', lastName: 'D', accountId: '0xb' },
    });
    expect(body.info.currencyCode).toBe('USDT');
    expect(body.info.cryptoParams.cryptoChain).toBe('TRX');
  });
  test('hand-typed direct submission keeps the user values', () => {
    const body = direct.buildRequestBody({
      txnId: 't', direction: 'out', amount: 1, currencyCode: 'USDT', cryptoChain: 'ETH',
      applicant: { type: 'individual', firstName: 'A', lastName: 'B', externalUserId: 'x', accountId: '0xa' },
      counterparty: { type: 'individual', firstName: 'C', lastName: 'D', accountId: '0xb' },
    });
    expect(body.info.currencyCode).toBe('USDT');
    expect(body.info.cryptoParams.cryptoChain).toBe('ETH');
  });
});

describe('emails show generic codes', () => {
  const n = new NotificationService({});
  test('transaction email html', () => {
    const html = n.buildTransactionEmailHtml({ dirLabel: 'Outbound', isOut: true, sdkUrl: 'u', amount: 5, currencyCode: 'USDT_ERC20', fromWallet: 'a', toWallet: 'b', txnId: 't' });
    expect(html).toContain('5 USDT');
    expect(html).not.toContain('USDT_ERC20');
  });
});
