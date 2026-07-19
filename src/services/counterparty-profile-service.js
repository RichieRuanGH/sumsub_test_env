'use strict';
/**
 * 出金受益人档案服务。
 * Outbound counterparty (beneficiary) profile service.
 *
 * 实际逻辑已抽取到 modules/src/counterparty-profile（可独立发布为 npm 包），本文件只是把
 * 项目的数据库连接接入该模块，并保留旧的函数式 API 以免改动调用方。
 * The actual logic now lives in modules/src/counterparty-profile (publishable as a standalone
 * npm package). This file just wires the project's database connection into that module and
 * keeps the old functional API so callers don't need to change.
 */
const { CounterpartyProfileModule } = require('../../modules');
const dbClient = require('./db-client');

const { service: counterpartyProfileModule } = CounterpartyProfileModule.forRoot({
  database: dbClient.getService(),
});

module.exports = {
  findProfile: (...args) => counterpartyProfileModule.findProfile(...args),
  saveProfile: (...args) => counterpartyProfileModule.saveProfile(...args),
};
