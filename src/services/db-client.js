'use strict';
/**
 * PostgreSQL 客户端（可选依赖）。
 *
 * 未配置 DATABASE_URL 时，isConfigured() 返回 false，调用方应据此优雅降级——
 * 数据库不可用绝不能影响现有 Sumsub/Fireblocks 业务流程。
 */
const { Pool } = require('pg');
const config = require('../config');

let _pool;
function getPool() {
  if (!_pool) {
    _pool = new Pool({ connectionString: config.database.url });
  }
  return _pool;
}

/** 是否已配置数据库连接 */
function isConfigured() {
  return !!config.database.url;
}

/**
 * 执行一条 SQL 查询。
 * @param {string} text - SQL 语句（使用 $1, $2... 占位符）
 * @param {Array} params - 参数列表
 * @returns {Promise<import('pg').QueryResult>}
 */
async function query(text, params = []) {
  if (!isConfigured()) {
    throw new Error('数据库未配置：请在 .env 中设置 DATABASE_URL');
  }
  return getPool().query(text, params);
}

module.exports = { isConfigured, query };
