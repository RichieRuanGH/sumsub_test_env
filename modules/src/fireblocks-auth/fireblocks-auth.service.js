'use strict';
/**
 * Fireblocks REST API 认证服务(单实例,RS256 JWT)
 * Fireblocks REST API auth service (single instance, RS256 JWT)
 *
 * 认证格式 / Authentication format:
 *   Header: X-API-Key: <apiKey>
 *   Header: Authorization: Bearer <jwt>
 *   JWT payload: { uri, nonce, iat, exp, sub: apiKey, bodyHash }
 *   JWT 使用 RSA-SHA256 + 私钥签名 / JWT signed with RSA-SHA256 + private key
 */
const crypto = require('crypto');
const fs = require('fs');
const axios = require('axios');

class FireblocksAuthService {
  /**
   * @param {object} config
   * @param {string} config.apiKey          - Fireblocks API Key
   * @param {string} [config.privateKey]    - RSA 私钥 PEM 字符串(与 privateKeyPath 二选一)
   * @param {string} [config.privateKey]    - RSA private key PEM string (either this or privateKeyPath)
   * @param {string} [config.privateKeyPath]- RSA 私钥文件路径(与 privateKey 二选一)
   * @param {string} [config.privateKeyPath]- RSA private key file path (either this or privateKey)
   * @param {string} [config.apiUrl]        - 默认 https://api.fireblocks.io
   */
  constructor(config) {
    if (!config?.apiKey) throw new Error('FireblocksAuthService: apiKey 未配置 (required)');
    if (!config.privateKey && !config.privateKeyPath) {
      throw new Error('FireblocksAuthService: privateKey 或 privateKeyPath 必须提供其一 (one is required)');
    }
    this.apiKey = config.apiKey;
    this.apiUrl = config.apiUrl || 'https://api.fireblocks.io';
    this._privateKey = config.privateKey || null;
    this._privateKeyPath = config.privateKeyPath || null;
  }

  // 缓存私钥(避免每次请求重复读文件) / Cache the private key (avoid re-reading the file every request)
  getPrivateKey() {
    if (this._privateKey) return this._privateKey;
    if (!this._privateKeyPath || !fs.existsSync(this._privateKeyPath)) {
      throw new Error(`Fireblocks 私钥文件未找到: ${this._privateKeyPath}`);
    }
    this._privateKey = fs.readFileSync(this._privateKeyPath, 'utf8');
    return this._privateKey;
  }

  static b64url(obj) {
    const str = typeof obj === 'string' ? obj : JSON.stringify(obj);
    return Buffer.from(str).toString('base64url');
  }

  /**
   * 为单次请求生成 JWT(TTL 30 秒) / Generates a JWT for one request (TTL 30 seconds)
   * @param {string} apiPath - 如 /v1/vault/accounts/1/ETH/addresses
   * @param {string} [bodyStr=''] - 请求体字符串(GET 请求传空字符串)
   */
  makeJwt(apiPath, bodyStr = '') {
    const now = Math.floor(Date.now() / 1000);
    const header = FireblocksAuthService.b64url({ alg: 'RS256', typ: 'JWT' });
    const payload = FireblocksAuthService.b64url({
      uri: apiPath,
      nonce: crypto.randomUUID(),
      iat: now,
      exp: now + 30,
      sub: this.apiKey,
      bodyHash: crypto.createHash('sha256').update(bodyStr).digest('hex'),
    });
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    const sig = signer.sign(this.getPrivateKey()).toString('base64url');
    return `${header}.${payload}.${sig}`;
  }

  getAuthHeaders(apiPath, bodyStr = '') {
    return {
      'X-API-Key': this.apiKey,
      Authorization: `Bearer ${this.makeJwt(apiPath, bodyStr)}`,
    };
  }

  async get(apiPath) {
    const res = await axios.get(`${this.apiUrl}${apiPath}`, {
      headers: { ...this.getAuthHeaders(apiPath), Accept: 'application/json' },
      timeout: 10000,
    });
    return res.data;
  }

  async post(apiPath, bodyStr = '') {
    const res = await axios.post(`${this.apiUrl}${apiPath}`, bodyStr || undefined, {
      headers: {
        ...this.getAuthHeaders(apiPath, bodyStr),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      timeout: 10000,
    });
    return res.data;
  }

  /** 是否已配置可用的 Fireblocks 凭证 / Whether usable Fireblocks credentials are configured */
  isConfigured() {
    try {
      this.getPrivateKey();
      return true;
    } catch {
      return false;
    }
  }
}

module.exports = { FireblocksAuthService };
