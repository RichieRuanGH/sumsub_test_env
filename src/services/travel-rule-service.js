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
const companyClientPersist = require('./company-client-persistence-service');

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

/**
 * 提交 Travel Rule 交易（POST /resources/applicants/{id}/kyt/txns/-/data）前，解析关联的本公司客户的
 * sourceKey 并放进 txnInfo.sourceKey，由 modules 层作为请求体顶层 sourceKey 提交。
 * 关联关系按 applicant 的 externalUserId 判断（入金/出金里 applicant 都是我方一侧的客户）：
 * txnInfo.userId 优先，其次 applicant.externalUserId。调用方已显式传入 txnInfo.sourceKey 时不覆盖；
 * 未关联到本公司客户、或客户没配置 sourceKey 时不设置该字段，即不提交这个参数。
 * 只用于"提交交易"接口——官方文档里 POST /resources/tr/sdk/init 没有 sourceKey 参数，不要用于 SDK 初始化。
 *
 * Before submitting a Travel Rule transaction (POST /resources/applicants/{id}/kyt/txns/-/data),
 * resolves the associated company client's sourceKey into txnInfo.sourceKey, which the modules layer
 * submits as the top-level sourceKey of the request body. The association is judged by the
 * applicant's externalUserId (in both directions the applicant is our own side's client): txnInfo.userId
 * first, then applicant.externalUserId. An explicit txnInfo.sourceKey from the caller is not
 * overridden; with no associated company client, or one without a sourceKey, the field is left unset
 * and the parameter is not submitted. Only for the submit-transaction endpoint — the official docs
 * define no sourceKey on POST /resources/tr/sdk/init, so don't use it for SDK initialization.
 */
async function withSourceKey(applicant, txnInfo) {
  if (txnInfo?.sourceKey) return txnInfo;
  const sourceKey = await companyClientPersist.findSourceKeyByExternalUserId(txnInfo?.userId || applicant?.externalUserId);
  return sourceKey ? { ...txnInfo, sourceKey } : txnInfo;
}

module.exports = {
  formatTxnDate: (...args) => TravelRuleService.formatTxnDate(...args),
  resolveSdkUrl,
  submitTravelRuleAutomated: async (applicant, txnInfo, ...rest) => travelRuleModule.submitTravelRuleAutomated(applicant, await withSourceKey(applicant, txnInfo), ...rest),
  initWebSDKToken: (...args) => travelRuleModule.initWebSDKToken(...args),
  findInboundTxn: (...args) => travelRuleModule.findInboundTxn(...args),
  queryInboundTxns: (...args) => travelRuleModule.queryInboundTxns(...args),
  createInboundTravelRule: async (applicant, txnInfo, ...rest) => travelRuleModule.createInboundTravelRule(applicant, await withSourceKey(applicant, txnInfo), ...rest),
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
