'use strict';
/**
 * Fireblocks Webhook 签名验证（RSA-SHA512）+ payload 解析。
 * Fireblocks webhook signature verification (RSA-SHA512) + payload parsing.
 *
 * 支持 Fireblocks Webhook 事件格式：
 * Supports the following Fireblocks webhook event formats:
 *   新格式: { eventType: "transaction.created", resourceId: "...", data: {...} }
 *   New format: { eventType: "transaction.created", resourceId: "...", data: {...} }
 *   旧格式: { type: "TRANSACTION_CREATED", data: {...} }
 *   Old format: { type: "TRANSACTION_CREATED", data: {...} }
 */
const crypto = require('crypto');
const config = require('../config');

function verifyFireblocksSignature(rawBodyStr, signature) {
  try {
    const verifier = crypto.createVerify('RSA-SHA512');
    verifier.write(rawBodyStr);
    verifier.end();
    return verifier.verify(config.fireblocks.publicKey, signature, 'base64');
  } catch (e) {
    console.error('[FB] 签名验证异常:', e.message);
    return false;
  }
}

// 公共工具：解析 webhook payload，提取事件类型 + data + resourceId
// Common utility: parse webhook payload, extract event type + data + resourceId
function parseWebhookPayload(rawBody) {
  let payload;
  if (Buffer.isBuffer(rawBody))             payload = JSON.parse(rawBody.toString());
  else if (typeof rawBody === 'string')     payload = JSON.parse(rawBody);
  else if (rawBody && typeof rawBody === 'object') payload = rawBody;
  else throw new Error('Empty or unreadable webhook body');

  // 支持新格式（eventType）和旧格式（type）
  // Supports the new format (eventType) and old format (type)
  const eventType = payload.eventType || payload.type || '';
  const isCreate  = eventType === 'transaction.created'
                 || eventType === 'TRANSACTION_CREATED';
  const data       = payload.data || {};
  const resourceId = payload.resourceId || null;
  // 多 workspace 场景下用于选择对应的 Fireblocks API Key/私钥（见 config.js 的 fireblocks.workspaces）
  // Used in multi-workspace setups to select the matching Fireblocks API Key/private key (see fireblocks.workspaces in config.js)
  const workspaceId = payload.workspaceId || null;

  // 交易状态更新事件，且已进入链上确认完成状态（此时 data.txHash 才会真正出现）
  // Transaction status update event that has reached on-chain confirmed/completed status (only then does data.txHash actually appear)
  const isStatusUpdate = eventType === 'transaction.status.updated'
                      || eventType === 'TRANSACTION_STATUS_UPDATED';
  const isCompleted     = isStatusUpdate && data.status === 'COMPLETED';

  return { payload, eventType, isCreate, isCompleted, data, resourceId, workspaceId };
}

module.exports = {
  verifyFireblocksSignature,
  parseWebhookPayload,
};
