'use strict';
/**
 * Sumsub Webhook 签名验证（HMAC-SHA256，x-payload-digest 请求头）。
 * Sumsub webhook signature verification (HMAC-SHA256, x-payload-digest header).
 *
 * 与原 tr.js 内联逻辑保持一致：若未配置 secret 或请求未带签名头，视为跳过校验（返回 true），
 * Consistent with the original inline logic in tr.js: if secret is not configured or the request has no signature header, verification is skipped (returns true),
 * 仅当两者都存在且不匹配时才判定验证失败。
 * verification only fails when both are present and they do not match.
 */
const crypto = require('crypto');

function verifySumsubSignature(rawBody, signature, secret) {
  if (!secret || !signature) return true;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return expected === signature;
}

module.exports = {
  verifySumsubSignature,
};
