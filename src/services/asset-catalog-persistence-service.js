'use strict';
/**
 * Fireblocks 资产 / 链公共对照表的数据库读写（表结构见 docker/migrations/048_fireblocks_asset_catalog.sql）。
 * Database access for the Fireblocks asset / chain public lookup tables (schema in
 * docker/migrations/048_fireblocks_asset_catalog.sql).
 *
 * 只做 SQL，不含任何业务判断（哪个 Workspace 对应哪张表、什么时候该刷新，都在 asset-code-service.js）。
 * 数据库未配置时所有函数静默返回空结果——转换功能会退回内置兜底表，绝不影响主流程。
 * SQL only, no business decisions (which Workspace maps to which table and when to refresh live in
 * asset-code-service.js). When the database isn't configured every function quietly returns an empty
 * result — the conversion falls back to the built-in table and never affects the main flow.
 */
const dbClient = require('./db-client');

/** 读出一个网络类型下的全部资产行（启动时载入内存用） */
/** Reads every asset row of one network type (loaded into memory at startup) */
async function loadAssets(networkType) {
  if (!dbClient.isConfigured()) return [];
  const r = await dbClient.query(
    `SELECT asset_id, currency_code, asset_name, chain_code, chain_name, blockchain_id, is_native, scope
       FROM fireblocks_asset_catalog WHERE network_type = $1`,
    [networkType]
  );
  return r.rows;
}

/** 读出一个网络类型下的全部链行 */
/** Reads every chain row of one network type */
async function loadBlockchains(networkType) {
  if (!dbClient.isConfigured()) return [];
  const r = await dbClient.query(
    `SELECT blockchain_id, chain_code, chain_name, is_test FROM fireblocks_blockchain_catalog WHERE network_type = $1`,
    [networkType]
  );
  return r.rows;
}

/**
 * 批量写入（upsert）资产行。用 unnest 一条 SQL 写完，避免整份刷新时几百次往返。
 * rows: [{ assetId, currencyCode, assetName, chainCode, chainName, blockchainId, isNative, scope }]
 * Bulk upsert of asset rows. One unnest statement, avoiding hundreds of round trips on a full refresh.
 */
async function upsertAssets(networkType, rows, { source, workspaceId }) {
  if (!dbClient.isConfigured() || !rows.length) return 0;
  await dbClient.query(
    `INSERT INTO fireblocks_asset_catalog
       (network_type, asset_id, currency_code, asset_name, chain_code, chain_name, blockchain_id, is_native, scope, source, workspace_id, updated_at)
     SELECT $1, t.asset_id, t.currency_code, t.asset_name, t.chain_code, t.chain_name, t.blockchain_id, t.is_native, t.scope, $2, $3, NOW()
       FROM unnest($4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::boolean[], $11::text[])
            AS t(asset_id, currency_code, asset_name, chain_code, chain_name, blockchain_id, is_native, scope)
     ON CONFLICT (network_type, asset_id) DO UPDATE SET
       currency_code = EXCLUDED.currency_code, asset_name = EXCLUDED.asset_name,
       chain_code = EXCLUDED.chain_code, chain_name = EXCLUDED.chain_name,
       blockchain_id = EXCLUDED.blockchain_id, is_native = EXCLUDED.is_native, scope = EXCLUDED.scope,
       source = EXCLUDED.source, workspace_id = EXCLUDED.workspace_id, updated_at = NOW()`,
    [
      networkType, source, workspaceId || null,
      rows.map((x) => x.assetId), rows.map((x) => x.currencyCode), rows.map((x) => x.assetName || null),
      rows.map((x) => x.chainCode), rows.map((x) => x.chainName || null), rows.map((x) => x.blockchainId || null),
      rows.map((x) => !!x.isNative), rows.map((x) => x.scope || null),
    ]
  );
  return rows.length;
}

/**
 * 批量写入（upsert）链行。
 * rows: [{ blockchainId, chainCode, chainName, legacyId, isTest }]
 * Bulk upsert of chain rows.
 */
async function upsertBlockchains(networkType, rows) {
  if (!dbClient.isConfigured() || !rows.length) return 0;
  await dbClient.query(
    `INSERT INTO fireblocks_blockchain_catalog
       (network_type, blockchain_id, chain_code, chain_name, fireblocks_legacy_id, is_test, updated_at)
     SELECT $1, t.blockchain_id, t.chain_code, t.chain_name, t.legacy_id, t.is_test, NOW()
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[])
            AS t(blockchain_id, chain_code, chain_name, legacy_id, is_test)
     ON CONFLICT (network_type, blockchain_id) DO UPDATE SET
       chain_code = EXCLUDED.chain_code, chain_name = EXCLUDED.chain_name,
       fireblocks_legacy_id = EXCLUDED.fireblocks_legacy_id, is_test = EXCLUDED.is_test, updated_at = NOW()`,
    [
      networkType,
      rows.map((x) => x.blockchainId), rows.map((x) => x.chainCode), rows.map((x) => x.chainName || null),
      rows.map((x) => x.legacyId || null), rows.map((x) => !!x.isTest),
    ]
  );
  return rows.length;
}

/** 读取某个网络类型最近一次整份刷新的记录；没有记录返回 null */
/** Reads the last full-refresh record of a network type; null when there is none */
async function getSyncState(networkType) {
  if (!dbClient.isConfigured()) return null;
  const r = await dbClient.query(
    `SELECT network_type, last_full_sync_at, workspace_id, asset_count, last_error, updated_at FROM fireblocks_asset_catalog_sync WHERE network_type = $1`,
    [networkType]
  );
  return r.rows[0] || null;
}

/** 整份刷新成功：记录时间/条数，清空错误 */
/** A full refresh succeeded: record the time/count and clear the error */
async function markSyncOk(networkType, { workspaceId, assetCount }) {
  if (!dbClient.isConfigured()) return;
  await dbClient.query(
    `INSERT INTO fireblocks_asset_catalog_sync (network_type, last_full_sync_at, workspace_id, asset_count, last_error, updated_at)
     VALUES ($1, NOW(), $2, $3, NULL, NOW())
     ON CONFLICT (network_type) DO UPDATE SET
       last_full_sync_at = NOW(), workspace_id = EXCLUDED.workspace_id, asset_count = EXCLUDED.asset_count,
       last_error = NULL, updated_at = NOW()`,
    [networkType, workspaceId || null, assetCount]
  );
}

/** 整份刷新失败：只记原因，不动 last_full_sync_at（下一次检查仍会判定为"该刷新了"并重试） */
/** A full refresh failed: records only the reason and leaves last_full_sync_at alone (the next check still deems it due and retries) */
async function markSyncFailed(networkType, { workspaceId, error }) {
  if (!dbClient.isConfigured()) return;
  await dbClient.query(
    `INSERT INTO fireblocks_asset_catalog_sync (network_type, workspace_id, last_error, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (network_type) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, last_error = EXCLUDED.last_error, updated_at = NOW()`,
    [networkType, workspaceId || null, String(error).slice(0, 1000)]
  );
}

module.exports = { loadAssets, loadBlockchains, upsertAssets, upsertBlockchains, getSyncState, markSyncOk, markSyncFailed };
