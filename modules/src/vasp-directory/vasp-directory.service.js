'use strict';
/**
 * Sumsub VASP 目录本地缓存服务(Sumsub API + Postgres)。
 * Sumsub VASP directory local cache service (Sumsub API + Postgres).
 *
 * 需要的表结构: Requires this table shape:
 *   travel_rule_vasp_cache(internal_id UNIQUE, name, raw JSONB, synced_at)
 */
const { resolveSumsub } = require('../_shared/resolve-sumsub');

const PAGE_SIZE = 100;

class VaspDirectoryService {
  /** @param {{sumsub:object, database:object}} config */
  constructor(config = {}) {
    this.sumsub = config.sumsub;
    this.db = config.database;
  }

  /**
   * 从 Sumsub 拉取全量 VASP 列表并 upsert 进本地缓存表。
   * 数据库未配置时直接跳过(返回 { synced: 0, skipped: true })。
   */
  async refreshVaspCache(envName) {
    if (!this.db?.isConfigured()) {
      console.warn('[VaspDirectoryModule] 数据库未配置,跳过缓存刷新');
      return { synced: 0, skipped: true };
    }

    const service = resolveSumsub(this.sumsub, envName);
    let offset = 0;
    let synced = 0;

    while (true) {
      const data = await service.get(
        `/resources/vasps/-;hidden=false,$null?limit=${PAGE_SIZE}&offset=${offset}&order=name`
      );
      const items = data?.list?.items || data?.list || data?.items || [];
      if (items.length === 0) break;

      for (const vasp of items) {
        const internalId = vasp.internalId || vasp.id;
        if (!internalId) continue;
        try {
          await this.db.query(
            `INSERT INTO travel_rule_vasp_cache (internal_id, name, raw, synced_at)
             VALUES ($1, $2, $3, NOW())
             ON CONFLICT (internal_id) DO UPDATE SET
               name = EXCLUDED.name, raw = EXCLUDED.raw, synced_at = NOW()`,
            [internalId, vasp.name || null, JSON.stringify(vasp)]
          );
          synced += 1;
        } catch (e) {
          console.warn(`[VaspDirectoryModule] 写入失败 (internalId=${internalId}):`, e.message);
        }
      }

      if (items.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }

    console.log(`[VaspDirectoryModule] 缓存刷新完成,共同步 ${synced} 条`);
    return { synced, skipped: false };
  }

  /** 按名称模糊查询本地缓存的 VASP 列表 */
  async listCachedVasps(query = '') {
    if (!this.db?.isConfigured()) return [];
    try {
      const result = await this.db.query(
        `SELECT internal_id, name, synced_at FROM travel_rule_vasp_cache
         WHERE $1 = '' OR name ILIKE '%' || $1 || '%'
         ORDER BY name ASC
         LIMIT 200`,
        [query]
      );
      return result.rows;
    } catch (e) {
      console.warn('[VaspDirectoryModule] 查询失败:', e.message);
      return [];
    }
  }
}

module.exports = { VaspDirectoryService };
