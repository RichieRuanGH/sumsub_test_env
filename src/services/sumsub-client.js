'use strict';
/**
 * Sumsub 签名 HTTP 客户端（支持按请求切换 sandbox / production）
 * Sumsub signed HTTP client (supports switching between sandbox / production per request)
 *
 * 纯粹的底层通信模块：只负责签名与发请求，不含任何业务逻辑。
 * A purely low-level communication module: only handles signing and sending requests, no business logic.
 * 供 applicant-service.js / travel-rule-service.js / 路由层的 /proxy 端点直接调用。
 * Called directly by applicant-service.js / travel-rule-service.js / the router layer's /proxy endpoint.
 *
 * 实际的签名与请求逻辑已抽取到 modules/src/sumsub-auth（可独立发布为 npm 包），
 * 本文件只是把项目 config.js 的多环境配置接入该模块，并保留旧的函数式 API 以免改动调用方。
 * The actual signing/request logic now lives in modules/src/sumsub-auth (publishable as a
 * standalone npm package). This file just wires the project's config.js multi-env config into
 * that module and keeps the old functional API so callers don't need to change.
 */
const { SumsubAuthModule, SumsubAuthService } = require('../../modules');
const config = require('../config');

const { environments, defaultEnv } = config.sumsub;

const registry = SumsubAuthModule.forEnvironments(environments, defaultEnv);

// envName 不传或无效时回退到 config.sumsub.defaultEnv
// Falls back to config.sumsub.defaultEnv when envName is not provided or invalid
function resolveEnv(envName) {
  const key = environments[envName] ? envName : defaultEnv;
  const envConfig = environments[key];
  if (!envConfig?.appToken || !envConfig?.secretKey) {
    throw new Error(`Sumsub 环境 "${key}" 未配置 appToken/secretKey，请检查 .env`);
  }
  return { key, ...envConfig };
}

function getService(envName) {
  const { key } = resolveEnv(envName);
  return registry.get(key);
}

function sign(envConfig, method, path, bodyStr = '') {
  return registry.get(envConfig.key).sign(method, path, bodyStr);
}

async function sumsubGet(path, envName) {
  return getService(envName).get(path);
}

// 第4个参数 { contentType } 可选，不传时行为与之前完全一致（application/json）。
// The 4th parameter { contentType } is optional; when omitted, behavior is unchanged (application/json).
// 供需要 application/x-ndjson 等非默认 Content-Type 的端点使用
// Used by endpoints that need a non-default Content-Type such as application/x-ndjson
async function sumsubPost(path, body = {}, envName, opts) {
  return getService(envName).post(path, body, opts);
}

async function sumsubDelete(path, envName) {
  return getService(envName).delete(path);
}

async function sumsubPatch(path, body = {}, envName) {
  return getService(envName).patch(path, body);
}

// 供其他 app 层 service（applicant-service.js 等）复用同一个 registry，
// 组装 modules/ 里的业务模块（ApplicantModule/TravelRuleModule 等）时避免重复解析凭证。
// Lets other app-level services reuse this same registry when composing modules/ business
// modules (ApplicantModule/TravelRuleModule etc.), avoiding re-parsing credentials.
function getRegistry() {
  return registry;
}

module.exports = {
  resolveEnv,
  sign,
  sumsubGet,
  sumsubPost,
  sumsubDelete,
  sumsubPatch,
  strictEncode: SumsubAuthService.strictEncode,
  getService,
  getRegistry,
};
