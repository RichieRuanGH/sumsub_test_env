'use strict';
/**
 * Sumsub 签名认证服务(单环境实例)
 * Sumsub signed-auth service (single-environment instance)
 *
 * 等价于 Nest 中的 @Injectable() Provider:不依赖任何框架,
 * 可在 Nest / Express / 独立脚本等任意宿主中直接 `new SumsubAuthService(config)` 使用。
 * Equivalent to a Nest @Injectable() provider: framework-free,
 * usable directly via `new SumsubAuthService(config)` in Nest, Express, or a standalone script.
 */
const crypto = require('crypto');
const axios = require('axios');

class SumsubAuthService {
  /**
   * @param {object} config
   * @param {string} config.appToken  - Sumsub App Token
   * @param {string} config.secretKey - Sumsub Secret Key
   * @param {string} [config.apiUrl]  - 默认 https://api.sumsub.com
   */
  constructor(config) {
    if (!config?.appToken || !config?.secretKey) {
      throw new Error('SumsubAuthService: appToken/secretKey 未配置 (required)');
    }
    this.apiUrl = config.apiUrl || 'https://api.sumsub.com';
    this.appToken = config.appToken;
    this.secretKey = config.secretKey;
  }

  /** 生成 Sumsub 签名请求头 / Builds Sumsub signed request headers */
  sign(method, path, bodyStr = '') {
    const ts = Math.floor(Date.now() / 1000).toString();
    const hmac = crypto.createHmac('sha256', this.secretKey);
    hmac.update(ts + method.toUpperCase() + path + bodyStr);
    return {
      'X-App-Token': this.appToken,
      'X-App-Access-Ts': ts,
      'X-App-Access-Sig': hmac.digest('hex'),
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
  }

  async get(path) {
    const res = await axios.get(this.apiUrl + path, { headers: this.sign('GET', path) });
    return res.data;
  }

  // 第3个参数 { contentType } 可选,用于 application/x-ndjson 等非默认 Content-Type
  // 3rd param { contentType } is optional, for non-default Content-Types like application/x-ndjson
  async post(path, body = {}, { contentType } = {}) {
    const bodyStr = JSON.stringify(body);
    const headers = this.sign('POST', path, bodyStr);
    if (contentType) headers['Content-Type'] = contentType;
    const res = await axios.post(this.apiUrl + path, bodyStr, { headers });
    return res.data;
  }

  async patch(path, body = {}) {
    const bodyStr = JSON.stringify(body);
    const res = await axios.patch(this.apiUrl + path, bodyStr, {
      headers: this.sign('PATCH', path, bodyStr),
    });
    return res.data;
  }

  async delete(path) {
    const res = await axios.delete(this.apiUrl + path, { headers: this.sign('DELETE', path) });
    return res.data;
  }

  // encodeURIComponent 不转义 ( ) ! * ',但 Sumsub 侧签名校验会将其按百分号编码规范化,
  // encodeURIComponent does not escape ( ) ! * ', but Sumsub's signature verification normalizes them via percent-encoding,
  // 此处对查询参数值做更严格编码以保持与服务端一致。
  // apply stricter encoding here to stay consistent with the server-side normalization.
  static strictEncode(str) {
    return encodeURIComponent(str).replace(/[()!*']/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  }
}

module.exports = { SumsubAuthService };
