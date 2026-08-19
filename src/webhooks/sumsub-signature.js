'use strict';
/**
 * Sumsub Webhook 签名验证（HMAC-SHA256，x-payload-digest 请求头）。
 * Sumsub webhook signature verification (HMAC-SHA256, x-payload-digest header).
 *
 * secret 未配置时返回 true（"无从校验"，是否放行由调用方显式决定并打日志）；
 * 但只要配置了 secret，请求就必须带签名头——缺 x-payload-digest 一律判定失败。
 *
 * 2026-08-19 安全修复：此前的实现是 `if (!secret || !signature) return true`，
 * 即"配了 secret 但请求不带签名头"也会被当作校验通过。由于 /api/tr/webhook 在
 * auth-middleware.js 的 EXEMPT_PATHS 里免登录开放，任何人只要 POST 一个不带
 * x-payload-digest 头的请求就能伪造 Sumsub 事件，进而通过
 * freeze-coordinator-service.js 触发已冻结入金资金的自动解冻。缺签名头现在与
 * 验签失败同等对待。
 *
 * Returns true when no secret is configured ("nothing to verify against" — whether to let the
 * request through is then an explicit, logged decision by the caller); but whenever a secret IS
 * configured, the request must carry a signature header — a missing x-payload-digest always fails.
 *
 * Security fix 2026-08-19: the previous implementation was `if (!secret || !signature) return true`,
 * i.e. "secret configured but no signature header present" also counted as verified. Since
 * /api/tr/webhook is exposed without a login via EXEMPT_PATHS in auth-middleware.js, anyone could
 * POST a request with no x-payload-digest header to forge a Sumsub event, and thereby trigger the
 * automatic unfreezing of frozen inbound funds through freeze-coordinator-service.js. A missing
 * signature header is now treated the same as a failed verification.
 */
const crypto = require('crypto');

function verifySumsubSignature(rawBody, signature, secret) {
  if (!secret) return true;
  if (!signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  // 定长恒时比较，避免用 === 逐字节短路比较泄漏 HMAC 前缀信息
  // Fixed-length constant-time comparison, avoiding the byte-wise short-circuit of === leaking
  // information about the expected HMAC's prefix
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf   = Buffer.from(String(signature), 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

module.exports = {
  verifySumsubSignature,
};
