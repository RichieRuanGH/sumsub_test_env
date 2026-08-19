'use strict';
/**
 * 手动操作审计日志（app_audit_log 表）。由 src/middleware/auth-middleware.js 的 auditLog()
 * 中间件在响应结束后调用，记录所有 /api/* 的 POST/PUT/PATCH/DELETE 请求——不含两个 webhook
 * 端点（它们已有自己的事件日志表 fireblocks_webhook_events / travel_rule_status_events，不重复
 * 记录），也不含 GET 查询（避免日志表被列表页的高频查询灌爆）。
 *
 * 写入失败只 console.warn，不抛错——这跟项目里其它 *-persistence-service.js 的 fail-open 惯例
 * 一致：审计日志本身不能成为拖垮/中断业务请求的原因。
 *
 * Manual-operation audit log (app_audit_log table). Called by the auditLog() middleware in
 * src/middleware/auth-middleware.js after the response finishes, recording every POST/PUT/PATCH/
 * DELETE request under /api/* — excluding the two webhook endpoints (they already have their own
 * event-log tables — fireblocks_webhook_events / travel_rule_status_events, no need to duplicate)
 * and excluding GET queries (to avoid the log table being flooded by high-frequency list-page reads).
 *
 * A write failure only logs a warning, never throws — the same fail-open convention as this
 * project's other *-persistence-service.js files: the audit log itself must never become a reason a
 * business request slows down or breaks.
 */
const dbClient = require('./db-client');

// 2026-08-19 补充 apptoken/apitoken/sessionsecret/credentialencryptionkey：
// POST/PATCH /api/tr/credentials 的请求体字段名是 appToken（见 sumsub-credential-service.js），
// 之前不在这张表里，导致 Sumsub App Token 明文落进 app_audit_log.request_body——而同一字段在
// 接口返回值里是走 credential-crypto.js 的 mask() 掩码的，两边对"是否敏感"的判断本来就该一致。
// Added apptoken/apitoken/sessionsecret/credentialencryptionkey on 2026-08-19: the request body
// field for POST/PATCH /api/tr/credentials is appToken (see sumsub-credential-service.js), which
// wasn't in this set, so the Sumsub App Token was landing in app_audit_log.request_body in
// plaintext — even though the same field is mask()-ed via credential-crypto.js in API responses.
// Both sides should agree on what counts as sensitive.
const SENSITIVE_KEYS = new Set([
  'password', 'newpassword', 'pass', 'secretkey', 'secretkeypem', 'privatekey',
  'apikey', 'clientsecret', 'webhooksecret', 'token', 'accesstoken', 'secret',
  'apptoken', 'apitoken', 'sessionsecret', 'credentialencryptionkey',
]);

/** 递归脱敏：已知敏感字段（大小写不敏感）替换成 "***"，其余原样保留 */
/** Recursively redacts known-sensitive fields (case-insensitive), leaving everything else as-is */
function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? '***' : redact(val);
    }
    return out;
  }
  return value;
}

async function record({ userId, username, method, path, statusCode, durationMs, requestBody, ip }) {
  if (!dbClient.isConfigured()) return;
  try {
    await dbClient.query(
      `INSERT INTO app_audit_log (user_id, username, method, path, status_code, duration_ms, request_body, ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [userId || null, username || null, method, path, statusCode || null, durationMs || null,
       requestBody ? JSON.stringify(redact(requestBody)) : null, ip || null]
    );
  } catch (e) {
    console.warn('[Audit Log] 写入失败:', e.message);
  }
}

async function list({ limit = 50, userId, path } = {}) {
  if (!dbClient.isConfigured()) return [];
  try {
    const conditions = [];
    const params = [];
    if (userId) { params.push(userId); conditions.push(`user_id = $${params.length}`); }
    if (path)   { params.push(`%${path}%`); conditions.push(`path ILIKE $${params.length}`); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);
    const result = await dbClient.query(
      `SELECT * FROM app_audit_log ${where} ORDER BY id DESC LIMIT $${params.length}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Audit Log] 查询失败:', e.message);
    return [];
  }
}

module.exports = { record, list, redact };
