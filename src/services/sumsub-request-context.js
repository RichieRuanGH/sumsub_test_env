'use strict';
/**
 * 当前请求所属的 Sumsub 凭证租户（clientId）的隐式传递。
 * Implicit propagation of the current request's Sumsub credential tenant (clientId).
 *
 * 用 AsyncLocalStorage 而不是给 env 一路加 clientId 参数：项目里 env 字符串已经被显式
 * 传递了几十处调用（sumsubGet/sumsubPost → modules/src/travel-rule 等），逐一加参数
 * 改动面过大。这里只需要在少数请求入口（手动出入金路由、两个 webhook 路由）调一次
 * runWithClientId()，sumsub-client.js 解析凭证时自动读取，中间所有函数签名不用动。
 *
 * Uses AsyncLocalStorage instead of threading a clientId parameter alongside env everywhere:
 * the env string is already passed explicitly through dozens of call sites in this project
 * (sumsubGet/sumsubPost -> modules/src/travel-rule etc.); adding a parameter to every one of
 * them would be a much larger change. Only a handful of request entry points (manual
 * outbound/inbound routes, the two webhook routes) need to call runWithClientId() once; every
 * function signature in between stays untouched, sumsub-client.js just reads it back when
 * resolving credentials.
 *
 * 例外：tr-hash-sync-service.js / counterparty-profile-capture-service.js 这类"当前请求登记，
 * 未来另一个请求里再用"的跨请求场景，AsyncLocalStorage 覆盖不到，需要各自把 clientId 存进
 * 自己的内存 Map，和现在存 env 的方式一致（见这两个文件）。
 * Exception: cross-request flows like tr-hash-sync-service.js /
 * counterparty-profile-capture-service.js ("register now, consumed by a different future
 * request") aren't covered by AsyncLocalStorage — they persist clientId in their own in-memory
 * Map, mirroring how they already persist env today (see those two files).
 */
const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

/** 在 fn（可为 async）执行期间，getCurrentClientId() 都会返回 clientId */
function runWithClientId(clientId, fn) {
  return storage.run({ clientId: clientId || null }, fn);
}

/** 未处于 runWithClientId() 包裹的调用链中时返回 null（即走原有静态 .env 兜底） */
function getCurrentClientId() {
  return storage.getStore()?.clientId || null;
}

module.exports = { runWithClientId, getCurrentClientId };
