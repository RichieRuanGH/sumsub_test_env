'use strict';
/**
 * Fireblocks REST API 客户端
 * Fireblocks REST API client
 * 使用 RS256 JWT 签名认证（API Key + RSA 私钥）
 * Uses RS256 JWT signature authentication (API Key + RSA private key)
 *
 * 认证格式：
 * Authentication format:
 *   Header: X-API-Key: <apiKey>
 *   Header: Authorization: Bearer <jwt>
 *   JWT payload: { uri, nonce, iat, exp, sub: apiKey, bodyHash }
 *   JWT 使用 RSA-SHA256 + auth/fireblocks_secret.key 签名
 *   JWT is signed using RSA-SHA256 + auth/fireblocks_secret.key
 */

const crypto = require('crypto');
const fs     = require('fs');
const axios  = require('axios');

const FB_API_BASE = 'https://api.fireblocks.io';

// lazy-load config to avoid circular require
let _cfg;
function cfg() {
  if (!_cfg) _cfg = require('../config').fireblocks;
  return _cfg;
}

// 缓存私钥（避免每次请求重复读文件）
// Cache the private key (avoid re-reading the file on every request)
let _privateKey;
function getPrivateKey() {
  if (_privateKey) return _privateKey;
  const keyPath = cfg().secretKeyPath;
  if (!keyPath || !fs.existsSync(keyPath)) {
    throw new Error(`Fireblocks 私钥文件未找到: ${keyPath}`);
  }
  _privateKey = fs.readFileSync(keyPath, 'utf8');
  return _privateKey;
}

// Base64URL 编码（Node 18 原生支持）
// Base64URL encoding (natively supported in Node 18)
function b64url(obj) {
  const str = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return Buffer.from(str).toString('base64url');
}

/**
 * 为每个请求生成 JWT（TTL 30秒）
 * Generates a JWT for each request (TTL 30 seconds)
 * @param {string} apiPath - 请求路径，如 /v1/vault/accounts/1/ETH/addresses
 * @param {string} apiPath - Request path, e.g. /v1/vault/accounts/1/ETH/addresses
 * @param {string} [bodyStr=''] - 请求体字符串（GET 请求传空字符串）
 * @param {string} [bodyStr=''] - Request body string (pass an empty string for GET requests)
 */
function makeJwt(apiPath, bodyStr = '') {
  const apiKey = cfg().apiKey;
  if (!apiKey) throw new Error('FIREBLOCKS_API_KEY 未配置，请在 .env 中设置');

  const now     = Math.floor(Date.now() / 1000);
  const header  = b64url({ alg: 'RS256', typ: 'JWT' });
  const payload = b64url({
    uri     : apiPath,
    nonce   : crypto.randomUUID(),
    iat     : now,
    exp     : now + 30,
    sub     : apiKey,
    bodyHash: crypto.createHash('sha256').update(bodyStr).digest('hex'),
  });

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const sig = signer.sign(getPrivateKey()).toString('base64url');

  return `${header}.${payload}.${sig}`;
}

async function fbGet(apiPath) {
  const jwt = makeJwt(apiPath);
  const res = await axios.get(`${FB_API_BASE}${apiPath}`, {
    headers: {
      'X-API-Key'    : cfg().apiKey,
      'Authorization': `Bearer ${jwt}`,
      'Accept'       : 'application/json',
    },
    timeout: 10000,
  });
  return res.data;
}

async function fbPost(apiPath, bodyStr = '') {
  const jwt = makeJwt(apiPath, bodyStr);
  const res = await axios.post(`${FB_API_BASE}${apiPath}`, bodyStr || undefined, {
    headers: {
      'X-API-Key'    : cfg().apiKey,
      'Authorization': `Bearer ${jwt}`,
      'Content-Type' : 'application/json',
      'Accept'       : 'application/json',
    },
    timeout: 10000,
  });
  return res.data;
}

/** 是否已配置 Fireblocks API 凭证 */
/** Whether Fireblocks API credentials are configured */
function isConfigured() {
  const c = cfg();
  return !!(c.apiKey && c.secretKeyPath && fs.existsSync(c.secretKeyPath));
}

/**
 * 冻结 Fireblocks 交易（阻止资金划转）
 * Freezes a Fireblocks transaction (blocks the fund transfer)
 * POST /v1/transactions/{txId}/freeze
 */
async function freezeTransaction(txId) {
  const path = `/v1/transactions/${encodeURIComponent(txId)}/freeze`;
  const data = await fbPost(path);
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
  const data = await fbPost(path);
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
  const data = await fbGet(path);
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

module.exports = { isConfigured, getVaultAddress, freezeTransaction, unfreezeTransaction };
