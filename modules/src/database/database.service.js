'use strict';
/**
 * PostgreSQL 连接服务(单实例)。数据库不可用/未配置时,isConfigured() 返回 false,
 * 调用方(其他业务模块)应据此优雅降级,而不是让 query() 抛出的异常向上传播到业务主流程。
 *
 * PostgreSQL connection service (single instance). When the database is unavailable/not
 * configured, isConfigured() returns false; callers (other business modules) should degrade
 * gracefully rather than letting exceptions from query() propagate into the main business flow.
 */
const { Pool } = require('pg');

class DatabaseService {
  /**
   * @param {object} config
   * @param {string} [config.connectionString] - Postgres 连接串;不传则视为未配置
   * @param {import('pg').Pool} [config.pool]   - 也可以直接传入已创建的 Pool(与其他模块共享连接池)
   */
  constructor(config = {}) {
    this._pool = config.pool || null;
    this._connectionString = config.connectionString || null;
  }

  isConfigured() {
    return !!(this._pool || this._connectionString);
  }

  getPool() {
    if (!this._pool) {
      if (!this._connectionString) {
        throw new Error('DatabaseService: 未配置 connectionString/pool (not configured)');
      }
      this._pool = new Pool({ connectionString: this._connectionString });
    }
    return this._pool;
  }

  async query(text, params = []) {
    if (!this.isConfigured()) {
      throw new Error('DatabaseService: 数据库未配置 (database not configured)');
    }
    return this.getPool().query(text, params);
  }
}

module.exports = { DatabaseService };
