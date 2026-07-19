'use strict';
/**
 * PostgreSQL 客户端（可选依赖）。
 * PostgreSQL client (optional dependency).
 *
 * 未配置 DATABASE_URL 时，isConfigured() 返回 false，调用方应据此优雅降级——
 * When DATABASE_URL is not configured, isConfigured() returns false and callers should gracefully degrade accordingly —
 * 数据库不可用绝不能影响现有 Sumsub/Fireblocks 业务流程。
 * database unavailability must never affect the existing Sumsub/Fireblocks business flows.
 *
 * 实际的连接池管理已抽取到 modules/src/database（可独立发布为 npm 包）。
 * The actual pool management now lives in modules/src/database (publishable as a standalone npm package).
 */
const { DatabaseModule } = require('../../modules');
const config = require('../config');

const { service } = DatabaseModule.forRoot({ connectionString: config.database.url });

/** 是否已配置数据库连接 */
/** Whether the database connection is configured */
function isConfigured() {
  return service.isConfigured();
}

/**
 * 执行一条 SQL 查询。
 * Executes a SQL query.
 * @param {string} text - SQL 语句（使用 $1, $2... 占位符）
 * @param {Array} params - 参数列表
 * @returns {Promise<import('pg').QueryResult>}
 */
async function query(text, params = []) {
  if (!isConfigured()) {
    throw new Error('数据库未配置：请在 .env 中设置 DATABASE_URL');
  }
  return service.query(text, params);
}

/** 供其他 app 层 service 复用同一个 DatabaseService 实例（避免重复建连接池） */
/** Lets other app-level services reuse this same DatabaseService instance (avoids duplicate pools) */
function getService() {
  return service;
}

module.exports = { isConfigured, query, getService };
