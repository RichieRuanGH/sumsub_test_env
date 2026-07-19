'use strict';
/**
 * Sumsub VASP 目录本地缓存服务。
 * Sumsub VASP directory local cache service.
 *
 * 实际逻辑已抽取到 modules/src/vasp-directory（可独立发布为 npm 包），本文件只是把项目
 * 凭证/数据库连接接入该模块，并保留旧的函数式 API 以免改动调用方。
 * The actual logic now lives in modules/src/vasp-directory (publishable as a standalone npm
 * package). This file just wires the project's credentials/database connection into that module
 * and keeps the old functional API so callers don't need to change.
 */
const { VaspDirectoryModule } = require('../../modules');
const sumsubClient = require('./sumsub-client');
const dbClient = require('./db-client');

const { service: vaspDirectoryModule } = VaspDirectoryModule.forRoot({
  sumsub: sumsubClient.getRegistry(),
  database: dbClient.getService(),
});

module.exports = {
  refreshVaspCache: (...args) => vaspDirectoryModule.refreshVaspCache(...args),
  listCachedVasps: (...args) => vaspDirectoryModule.listCachedVasps(...args),
};
