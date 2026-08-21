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
const dbClient = require('./db-client');
const credentialCrypto = require('./credential-crypto');
const requestContext = require('./sumsub-request-context');

const { environments, defaultEnv } = config.sumsub;

const registry = SumsubAuthModule.forEnvironments(environments, defaultEnv);

// 多租户凭证（sumsub_credentials 表）动态解析出的 SumsubAuthService 缓存，key 为 `${clientId}::${env}`。
// 之所以是"同步 Map + 请求入口处提前异步预热"而不是让 getService()/registry.get() 本身变成 async：
// resolveSumsub(this.sumsub, envName).post(...) 这类调用链（modules/src/travel-rule 等 20+ 处）
// 全部假设 .get(envName) 同步返回一个已就绪的 service 实例，改成 async 会波及所有这些调用点。
// 路由入口在进入 requestContext.runWithClientId() 之前先 await ensureDynamicCredential()，
// 保证深层同步 registry.get() 命中时缓存必然已经预热好。
//
// Dynamic-credential (sumsub_credentials table) SumsubAuthService cache, keyed by
// `${clientId}::${env}`. Why "sync Map + async pre-warm at the request entry point" instead of
// making getService()/registry.get() itself async: call chains like
// resolveSumsub(this.sumsub, envName).post(...) (20+ call sites across modules/src/travel-rule
// etc.) all assume .get(envName) synchronously returns an already-ready service instance —
// making it async would ripple through every one of those call sites. Route entry points instead
// `await ensureDynamicCredential()` before entering requestContext.runWithClientId(), guaranteeing
// the cache is already warm by the time the synchronous registry.get() deep in the call chain reads it.
const dynamicServices = new Map();

/** 请求入口处调用：确保 (clientId, env) 对应的凭证已从 DB 加载进同步缓存，供后续同步解析读取 */
async function ensureDynamicCredential(clientId, env) {
  if (!clientId || !env) return null;
  const key = `${clientId}::${env}`;
  if (dynamicServices.has(key)) return dynamicServices.get(key);
  if (!dbClient.isConfigured()) { dynamicServices.set(key, null); return null; }

  const result = await dbClient.query(
    `SELECT app_token, secret_key_enc, api_url FROM sumsub_credentials
      WHERE client_id = $1 AND env = $2 AND is_active = true LIMIT 1`,
    [clientId, env]
  );
  const row = result.rows[0];
  const svc = row
    ? new SumsubAuthService({ appToken: row.app_token, secretKey: credentialCrypto.decrypt(row.secret_key_enc), apiUrl: row.api_url })
    : null;
  dynamicServices.set(key, svc);
  return svc;
}

/** 凭证增删改后使缓存失效（由 sumsub-credential-service.js 写操作后调用），不传参代表清空全部 */
function invalidateDynamicCredential(clientId, env) {
  if (clientId && env) dynamicServices.delete(`${clientId}::${env}`);
  else dynamicServices.clear();
}

// 纯粹的 env 名称归一化（sandbox/production），不涉及凭证是否存在——凭证校验完全交给
// getService()。envName 不传或无效时回退到 config.sumsub.defaultEnv。
// Pure env-name normalization (sandbox/production), does not check whether a credential
// exists for it — that check belongs entirely to getService(). Falls back to
// config.sumsub.defaultEnv when envName is not provided or invalid.
function resolveEnv(envName) {
  const key = environments[envName] ? envName : defaultEnv;
  return { key, ...environments[key] };
}

// 当前请求必须已通过 runWithClientId() 绑定 clientId、且该 (clientId, envName) 组合已被
// ensureDynamicCredential() 从 sumsub_credentials 表预热出一条已注册凭证，否则一律报错——
// 不再回退到静态 .env 双环境配置（那只是多租户凭证体系上线前的开发期脚手架，用户已确认
// 正式使用后不应再作为兜底，2026-08-20）。
// The current request must have a clientId bound via runWithClientId(), with
// ensureDynamicCredential() having pre-warmed a registered credential for that
// (clientId, envName) pair from the sumsub_credentials table — otherwise this throws. No more
// falling back to the static two-environment .env config (that was only dev-era scaffolding
// from before the multi-tenant credential system existed; user confirmed it should no longer
// serve as a production fallback, 2026-08-20).
function getService(envName) {
  const { key } = resolveEnv(envName);
  const clientId = requestContext.getCurrentClientId();
  const dynamicSvc = clientId ? dynamicServices.get(`${clientId}::${key}`) : null;
  if (!dynamicSvc) {
    throw new Error(`未找到已注册的 Sumsub 凭证（clientId=${clientId || '(未绑定)'} env=${key}），请先在"Sumsub 凭证管理"中注册后重试`);
  }
  return dynamicSvc;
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
// 这些业务模块内部通过 resolveSumsub(this.sumsub, envName) 直接调用 registry.get(envName)，
// 绕过了上面的 getService()，所以这里返回的不是原始 registry，而是一个同样查一遍动态凭证层
// 的包装对象，保证 applicant-service.js/travel-rule-service.js 等也能感知多租户凭证。
//
// Lets other app-level services reuse this same registry when composing modules/ business
// modules (ApplicantModule/TravelRuleModule etc.), avoiding re-parsing credentials. Those business
// modules call registry.get(envName) directly via resolveSumsub(this.sumsub, envName), bypassing
// getService() above — so what's returned here isn't the raw registry, but a wrapper that runs
// the same dynamic-credential check, so applicant-service.js/travel-rule-service.js etc. are also
// multi-tenant-credential-aware.
function getRegistry() {
  return { services: registry.services, get: getService };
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
  ensureDynamicCredential,
  invalidateDynamicCredential,
};
