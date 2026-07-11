'use strict';
/**
 * Sumsub 签名 HTTP 客户端（支持按请求切换 sandbox / production）
 *
 * 纯粹的底层通信模块：只负责签名与发请求，不含任何业务逻辑。
 * 供 applicant-service.js / travel-rule-service.js / 路由层的 /proxy 端点直接调用。
 */
const crypto = require('crypto');
const axios  = require('axios');
const config = require('../config');

const { environments, defaultEnv } = config.sumsub;

// envName 不传或无效时回退到 config.sumsub.defaultEnv
function resolveEnv(envName) {
  const key       = environments[envName] ? envName : defaultEnv;
  const envConfig = environments[key];
  if (!envConfig?.appToken || !envConfig?.secretKey) {
    throw new Error(`Sumsub 环境 "${key}" 未配置 appToken/secretKey，请检查 .env`);
  }
  return { key, ...envConfig };
}

function sign(envConfig, method, path, bodyStr = '') {
  const ts   = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto.createHmac('sha256', envConfig.secretKey);
  hmac.update(ts + method.toUpperCase() + path + bodyStr);
  return {
    'X-App-Token'      : envConfig.appToken,
    'X-App-Access-Ts'  : ts,
    'X-App-Access-Sig' : hmac.digest('hex'),
    'Accept'           : 'application/json',
    'Content-Type'     : 'application/json',
  };
}

async function sumsubGet(path, envName) {
  const envConfig = resolveEnv(envName);
  const res = await axios.get(envConfig.apiUrl + path, { headers: sign(envConfig, 'GET', path) });
  return res.data;
}

async function sumsubPost(path, body = {}, envName) {
  const envConfig = resolveEnv(envName);
  const bodyStr = JSON.stringify(body);
  const res = await axios.post(envConfig.apiUrl + path, bodyStr, { headers: sign(envConfig, 'POST', path, bodyStr) });
  return res.data;
}

async function sumsubDelete(path, envName) {
  const envConfig = resolveEnv(envName);
  const res = await axios.delete(envConfig.apiUrl + path, { headers: sign(envConfig, 'DELETE', path) });
  return res.data;
}

async function sumsubPatch(path, body = {}, envName) {
  const envConfig = resolveEnv(envName);
  const bodyStr = JSON.stringify(body);
  const res = await axios.patch(envConfig.apiUrl + path, bodyStr, { headers: sign(envConfig, 'PATCH', path, bodyStr) });
  return res.data;
}

// encodeURIComponent 不转义 ( ) ! * '，但 Sumsub 侧签名校验会将其按百分号编码规范化，
// 导致我们计算 HMAC 用的 path 与服务端重建的 path 不一致（signature mismatch）。
// 这里对查询参数值做更严格的编码，确保与服务端归一化结果一致。
function strictEncode(str) {
  return encodeURIComponent(str).replace(/[()!*']/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

module.exports = {
  resolveEnv,
  sign,
  sumsubGet,
  sumsubPost,
  sumsubDelete,
  sumsubPatch,
  strictEncode,
};
