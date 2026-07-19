'use strict';
/**
 * Fireblocks REST API 客户端
 * Fireblocks REST API client
 * 使用 RS256 JWT 签名认证（API Key + RSA 私钥）
 * Uses RS256 JWT signature authentication (API Key + RSA private key)
 *
 * 实际的 JWT 签名与请求逻辑已抽取到 modules/src/fireblocks-auth（可独立发布为 npm 包），
 * 本文件只是把项目 config.js 的凭证接入该模块，并保留旧的业务函数（freeze/unfreeze/getVaultAddress）
 * 以免改动调用方。
 * The actual JWT signing/request logic now lives in modules/src/fireblocks-auth (publishable as a
 * standalone npm package). This file just wires the project's config.js credentials into that
 * module and keeps the old business-level functions (freeze/unfreeze/getVaultAddress) so callers
 * don't need to change.
 */
const fs = require('fs');
const { FireblocksAuthModule } = require('../../modules');

// lazy-load config + service to avoid circular require and to only fail
// once credentials are actually needed (matches previous behavior)
let _service;
function service() {
  if (_service) return _service;
  const cfg = require('../config').fireblocks;
  _service = FireblocksAuthModule.forRoot({
    apiKey: cfg.apiKey,
    privateKeyPath: cfg.secretKeyPath,
    apiUrl: cfg.apiUrl,
  }).service;
  return _service;
}

/** 是否已配置 Fireblocks API 凭证 */
/** Whether Fireblocks API credentials are configured */
function isConfigured() {
  const cfg = require('../config').fireblocks;
  return !!(cfg.apiKey && cfg.secretKeyPath && fs.existsSync(cfg.secretKeyPath));
}

/**
 * 冻结 Fireblocks 交易（阻止资金划转）
 * Freezes a Fireblocks transaction (blocks the fund transfer)
 * POST /v1/transactions/{txId}/freeze
 */
async function freezeTransaction(txId) {
  const path = `/v1/transactions/${encodeURIComponent(txId)}/freeze`;
  const data = await service().post(path);
  console.log(`[FB API] 冻结交易 ${txId}:`, JSON.stringify(data));
  return data;
}

/**
 * 解冻 Fireblocks 交易（恢复资金划转）
 * Unfreezes a Fireblocks transaction (restores the fund transfer)
 * POST /v1/transactions/{txId}/unfreeze
 */
async function unfreezeTransaction(txId) {
  const path = `/v1/transactions/${encodeURIComponent(txId)}/unfreeze`;
  const data = await service().post(path);
  console.log(`[FB API] 解冻交易 ${txId}:`, JSON.stringify(data));
  return data;
}

/**
 * 查询 Vault 账户指定资产的钱包地址
 * Queries the wallet address for a given asset in a Vault account
 * GET /v1/vault/accounts/{vaultAccountId}/{assetId}/addresses
 *
 * 优先返回 Permanent 类型地址，否则返回列表第一项
 * Prefers returning a Permanent-type address, otherwise returns the first item in the list
 * @param {string|number} vaultAccountId
 * @param {string} assetId - 如 "ETH", "ETH_TEST5"
 * @param {string} assetId - e.g. "ETH", "ETH_TEST5"
 * @returns {Promise<string|null>} 钱包地址字符串，失败返回 null
 * @returns {Promise<string|null>} Wallet address string, or null on failure
 */
async function getVaultAddress(vaultAccountId, assetId) {
  const path = `/v1/vault/accounts/${encodeURIComponent(vaultAccountId)}/${encodeURIComponent(assetId)}/addresses`;
  const data = await service().get(path);
  // Fireblocks API 返回直接数组 [{address, type, ...}]，非 {addresses:[...]}
  // Fireblocks API returns a direct array [{address, type, ...}], not {addresses:[...]}
  const addrs = Array.isArray(data) ? data : (data?.addresses || []);
  if (!addrs.length) {
    console.warn(`[FB API] vault=${vaultAccountId} asset=${assetId} 无地址记录`);
    return null;
  }
  const perm = addrs.find(a => (a.type || '').toLowerCase() === 'permanent');
  const addr = (perm || addrs[0])?.address || null;
  console.log(`[FB API] vault=${vaultAccountId} asset=${assetId} → ${addr || '(无地址)'}`);
  return addr;
}

// 供其他 app 层 service（freeze-coordinator-service.js 等）复用同一个 FireblocksAuthService 实例。
// 调用前请先用 isConfigured() 判断,未配置凭证时构造会抛出异常。
// Lets other app-level services reuse this same FireblocksAuthService instance. Callers should
// check isConfigured() first — construction throws if credentials aren't configured.
function getService() {
  return service();
}

module.exports = { isConfigured, getVaultAddress, freezeTransaction, unfreezeTransaction, getService };
