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

/**
 * 从 /resources/tr/sdk/init（initWebSDKToken/initInboundWebSDK）的原始返回值里取用于邮件的链接。
 * 官方文档确认该接口除 token 外还直接返回一个可直接打开的 link 字段（Sumsub 自己托管的 WebSDK
 * 页面，已经带着这次调用提交的 txnInfo 上下文，见 https://docs.sumsub.com/reference/initiate-sdk-for-travel-rule-transaction），
 * 已用真实沙盒响应验证（{token, link, ttlInSecs}）——优先用它，不再需要本项目自己的
 * travel-rule.html?token= 中转页面。tokenData.link 缺失时（未预期的响应形态变化）才回退到内部
 * 页面，保证邮件发送不会因为这一个字段缺失就直接失败。
 *
 * Extracts the email-bound link from the raw response of /resources/tr/sdk/init
 * (initWebSDKToken/initInboundWebSDK). Per Sumsub's official docs, this endpoint returns a directly
 * openable `link` field alongside `token` — a Sumsub-hosted WebSDK page that already carries the
 * txnInfo context submitted in this same call (see
 * https://docs.sumsub.com/reference/initiate-sdk-for-travel-rule-transaction), verified against a
 * real sandbox response ({token, link, ttlInSecs}) — preferred over this project's own
 * travel-rule.html?token= relay page. Falls back to the internal page only when tokenData.link is
 * missing (an unexpected response shape change), so a single missing field never outright breaks
 * email sending.
 */
function resolveSdkUrl(tokenData, direction) {
  if (tokenData?.link) return tokenData.link;
  return `${config.app.baseUrl}/travel-rule.html?token=${encodeURIComponent(tokenData?.token || '')}&direction=${direction}`;
}

module.exports = {
  formatTxnDate: (...args) => TravelRuleService.formatTxnDate(...args),
  resolveSdkUrl,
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
  importWalletAddresses: (...args) => travelRuleModule.importWalletAddresses(...args),
  getWalletAddressRecord: (...args) => travelRuleModule.getWalletAddressRecord(...args),
};
