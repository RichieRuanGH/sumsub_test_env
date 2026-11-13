'use strict';
// Workspace 的网络类型（mainnet / testnet）：新增必选、可单独修改、默认凭证来自环境变量、按它决定读写哪张公共表。
// A Workspace's network type (mainnet / testnet): required on add, changeable on its own, the default credentials
// take it from an env var, and it decides which public table is read/written.
jest.mock('../src/services/db-client', () => ({ isConfigured: jest.fn(() => true), query: jest.fn(async () => ({ rows: [{ webhook_id: null }] })) }));
jest.mock('../src/services/credential-crypto', () => ({ encrypt: (s) => `enc(${s})`, decrypt: (s) => s.replace(/^enc\(|\)$/g, '') }));

const dbClient = require('../src/services/db-client');
const config = require('../src/config');
const ws = require('../src/services/fireblocks-workspace-service');

const PEM = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----';
const base = { apiKey: 'key-1', secretKeyPem: PEM };

beforeEach(() => dbClient.query.mockClear());

describe('adding a Workspace', () => {
  test('a brand-new workspace must say mainnet or testnet — no default, no probing', async () => {
    await expect(ws.add({ id: 'ws-new-a', ...base })).rejects.toThrow(/networkType is required/);
    expect(dbClient.query).not.toHaveBeenCalled();
  });
  test('only mainnet / testnet are accepted', async () => {
    await expect(ws.add({ id: 'ws-new-b', ...base, networkType: 'sandbox' })).rejects.toThrow(/mainnet' or 'testnet/);
    await expect(ws.add({ id: 'ws-new-b', ...base, networkType: 'MAINNET' })).rejects.toThrow(/mainnet' or 'testnet/);
  });
  test('the chosen value is saved and returned', async () => {
    const entry = await ws.add({ id: 'ws-new-c', ...base, networkType: 'testnet' });
    expect(entry.networkType).toBe('testnet');
    expect(dbClient.query.mock.calls[0][1][6]).toBe('testnet');
    expect(ws.getNetworkType('ws-new-c')).toBe('testnet');
    expect(ws.list().find((w) => w.id === 'ws-new-c').networkType).toBe('testnet');
  });
  test('re-adding an existing workspace without networkType (e.g. rotating the key) keeps the stored value', async () => {
    await ws.add({ id: 'ws-new-d', ...base, networkType: 'mainnet' });
    const again = await ws.add({ id: 'ws-new-d', ...base, apiKey: 'key-2' });
    expect(again.networkType).toBe('mainnet');
    expect(ws.getNetworkType('ws-new-d')).toBe('mainnet');
  });
});

describe('changing the network type', () => {
  test('updates the database and the in-memory cache without touching credentials', async () => {
    await ws.add({ id: 'ws-chg-a', ...base, networkType: 'mainnet' });
    dbClient.query.mockClear();
    const r = await ws.updateNetworkType('ws-chg-a', 'testnet');
    expect(r).toMatchObject({ id: 'ws-chg-a', networkType: 'testnet' });
    expect(dbClient.query.mock.calls[0][0]).toMatch(/UPDATE fireblocks_workspaces SET network_type/);
    expect(dbClient.query.mock.calls[0][0]).not.toMatch(/api_key|secret_key/);
    expect(ws.getNetworkType('ws-chg-a')).toBe('testnet');
  });
  test('rejects an invalid value, an unknown workspace, and the default credentials', async () => {
    await expect(ws.updateNetworkType('ws-chg-a', 'prod')).rejects.toThrow();
    await expect(ws.updateNetworkType('no-such-ws', 'mainnet')).rejects.toThrow(/workspace not found/);
    await expect(ws.updateNetworkType('(default)', 'mainnet')).rejects.toThrow(/FIREBLOCKS_NETWORK_TYPE/);
  });
});

describe('getNetworkType()', () => {
  test('a missing / "(default)" / unknown workspace id falls back to the default credentials (FIREBLOCKS_NETWORK_TYPE)', () => {
    const def = config.fireblocks.networkType;
    expect(['mainnet', 'testnet']).toContain(def);
    expect(ws.getNetworkType(undefined)).toBe(def);
    expect(ws.getNetworkType('(default)')).toBe(def);
    expect(ws.getNetworkType('never-heard-of-it')).toBe(def);
  });
  test('the default credentials are listed read-only with their env-var network type', () => {
    const original = config.fireblocks.apiKey;
    config.fireblocks.apiKey = 'default-key';
    try {
      const d = ws.list().find((w) => w.isDefault);
      expect(d.networkType).toBe(config.fireblocks.networkType);
    } finally { config.fireblocks.apiKey = original; }
  });
});

describe('reloadCache() during an EC2 deploy (new app starts BEFORE migration 048 runs)', () => {
  const row = (id) => ({ id, label: id, api_key: 'k', secret_key_pem_enc: `enc(${PEM})`, api_url: 'https://api.fireblocks.io', webhook_id: null });

  test('a missing network_type column (42703) falls back to the old query instead of losing every workspace', async () => {
    const colErr = Object.assign(new Error('column "network_type" does not exist'), { code: '42703' });
    dbClient.query
      .mockRejectedValueOnce(colErr)
      .mockResolvedValueOnce({ rows: [row('ws-old-a'), row('ws-old-b')] });
    await ws.reloadCache();
    expect(dbClient.query).toHaveBeenCalledTimes(2);
    expect(dbClient.query.mock.calls[1][0]).not.toMatch(/network_type/);
    expect(ws.hasCached('ws-old-a')).toBe(true);
    expect(ws.hasCached('ws-old-b')).toBe(true);
    expect(ws.getNetworkType('ws-old-a')).toBe('mainnet');     // 迁移前按默认 mainnet / the default mainnet before the migration
  });

  test('once the column exists, the real value is read', async () => {
    dbClient.query.mockResolvedValueOnce({ rows: [{ ...row('ws-new-t'), network_type: 'testnet' }] });
    await ws.reloadCache();
    expect(ws.getNetworkType('ws-new-t')).toBe('testnet');
  });

  test('any other database error still propagates (so startup retries)', async () => {
    dbClient.query.mockRejectedValueOnce(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));
    await expect(ws.reloadCache()).rejects.toThrow(/connection refused/);
  });
});
