'use strict';
/**
 * Sumsub VASP 目录本地缓存服务。
 * Sumsub VASP directory local cache service.
 *
 * 独立工具，对应"添加白名单钱包"官方方案的第三步——本地缓存常用 VASP 的
 * A standalone utility corresponding to step 3 of the official "add whitelisted wallet" approach — locally caching
 * internalId，减少每次都去查询 Sumsub VASP 列表。
 * commonly-used VASPs' internalId to avoid querying the Sumsub VASP list every time.
 *
 * 注意：这不是出金全自动提交的硬依赖——counterparty 的 VASP internalId
 * Note: this is not a hard dependency of fully automated outbound submission — the counterparty's VASP internalId
 * 是在 counterparty-profile-capture-service.js 里直接从已完成的 KYT 记录
 * is captured directly from the completed KYT record in counterparty-profile-capture-service.js
 * 捕获的，不依赖这张缓存表。此服务主要供未来人工/前端选择 VASP 时使用。
 * and does not depend on this cache table. This service is mainly for future manual/frontend VASP selection.
 */
const dbClient = require('./db-client');
const { sumsubGet } = require('./sumsub-client');

const PAGE_SIZE = 100;

/**
 * 从 Sumsub 拉取全量 VASP 列表并 upsert 进本地缓存表。
 * Fetches the full VASP list from Sumsub and upserts it into the local cache table.
 * 数据库未配置时直接跳过（返回 { synced: 0, skipped: true }）。
 * Skips directly if the database is not configured (returns { synced: 0, skipped: true }).
 */
async function refreshVaspCache(envName) {
  if (!dbClient.isConfigured()) {
    console.warn('[VASP Directory] 数据库未配置，跳过缓存刷新');
    return { synced: 0, skipped: true };
  }

  let offset = 0;
  let synced = 0;

  while (true) {
    const data = await sumsubGet(
      `/resources/vasps/-;hidden=false,$null?limit=${PAGE_SIZE}&offset=${offset}&order=name`,
      envName
    );
    const items = data?.list?.items || data?.list || data?.items || [];
    if (items.length === 0) break;

    for (const vasp of items) {
      const internalId = vasp.internalId || vasp.id;
      if (!internalId) continue;
      try {
        await dbClient.query(
          `INSERT INTO travel_rule_vasp_cache (internal_id, name, raw, synced_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (internal_id) DO UPDATE SET
             name = EXCLUDED.name, raw = EXCLUDED.raw, synced_at = NOW()`,
          [internalId, vasp.name || null, JSON.stringify(vasp)]
        );
        synced += 1;
      } catch (e) {
        console.warn(`[VASP Directory] 写入失败 (internalId=${internalId}):`, e.message);
      }
    }

    if (items.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }

  console.log(`[VASP Directory] 缓存刷新完成，共同步 ${synced} 条`);
  return { synced, skipped: false };
}

/**
 * 按名称模糊查询本地缓存的 VASP 列表。
 * Fuzzy-searches the locally cached VASP list by name.
 * 数据库未配置或查询失败时返回空数组。
 * Returns an empty array if the database is not configured or the query fails.
 */
async function listCachedVasps(query = '') {
  if (!dbClient.isConfigured()) return [];
  try {
    const result = await dbClient.query(
      `SELECT internal_id, name, synced_at FROM travel_rule_vasp_cache
       WHERE $1 = '' OR name ILIKE '%' || $1 || '%'
       ORDER BY name ASC
       LIMIT 200`,
      [query]
    );
    return result.rows;
  } catch (e) {
    console.warn('[VASP Directory] 查询失败:', e.message);
    return [];
  }
}

module.exports = { refreshVaspCache, listCachedVasps };
