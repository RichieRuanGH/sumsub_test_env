'use strict';
/**
 * Travel Rule 业务逻辑（出金分支1/2 + 入金 After Deposit）。
 * Travel Rule business logic (outbound Branch 1/2 + inbound After Deposit).
 *
 * 实际逻辑已抽取到 modules/src/travel-rule（可独立发布为 npm 包），本文件只是把项目
 * 凭证/配置接入该模块，并保留旧的函数式 API 以免改动调用方（路由层 / fireblocks-transaction-service.js）。
 * The actual logic now lives in modules/src/travel-rule (publishable as a standalone npm
 * package). This file just wires the project's credentials/config into that module and keeps
 * the old functional API so callers (the routing layer / fireblocks-transaction-service.js)
 * don't need to change.
 */
const config = require('../config');
const { TravelRuleModule, TravelRuleService } = require('../../modules');
const sumsubClient = require('./sumsub-client');

const { service: travelRuleModule } = TravelRuleModule.forRoot({
  sumsub: sumsubClient.getRegistry(),
  trLevelName: config.sumsub.trLevelName,
  sdkTtlSecs: config.sumsub.sdkTtlSecs,
});

module.exports = {
  formatTxnDate: (...args) => TravelRuleService.formatTxnDate(...args),
  submitTravelRuleAutomated: (...args) => travelRuleModule.submitTravelRuleAutomated(...args),
  initWebSDKToken: (...args) => travelRuleModule.initWebSDKToken(...args),
  findInboundTxn: (...args) => travelRuleModule.findInboundTxn(...args),
  queryInboundTxns: (...args) => travelRuleModule.queryInboundTxns(...args),
  createInboundTravelRule: (...args) => travelRuleModule.createInboundTravelRule(...args),
  initInboundWebSDK: (...args) => travelRuleModule.initInboundWebSDK(...args),
  updateTravelRuleHash: (...args) => travelRuleModule.updateTravelRuleHash(...args),
  getKytTransaction: (...args) => travelRuleModule.getKytTransaction(...args),
  confirmWalletOwnership: (...args) => travelRuleModule.confirmWalletOwnership(...args),
  getApplicantAction: (...args) => travelRuleModule.getApplicantAction(...args),
  generateWebSDKLink: (...args) => travelRuleModule.generateWebSDKLink(...args),
  generateSdkPermalink: (...args) => travelRuleModule.generateSdkPermalink(...args),
  reviewKytTransaction: (...args) => travelRuleModule.reviewKytTransaction(...args),
};
