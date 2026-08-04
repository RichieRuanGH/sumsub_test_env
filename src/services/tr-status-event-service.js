'use strict';
/**
 * Travel Rule 状态记录持久化。
 * Travel Rule status-event persistence.
 *
 * 记录 Sumsub 就某笔 KYT/Travel Rule 交易返回的各类状态事件——webhook 推送、人工状态查询、
 * 人工审批(GREEN)/拒绝(RED)、生成 WebSDK 验证链接——供合规人员在管理面板回溯一笔交易的
 * 完整状态变化历史。与 tr-event-log.js(进程内存,最近 50 条全量 webhook,不按交易归类,
 * 重启即丢失)不同,本表按 kyt_txn_id/txn_id 归类查询,且落盘持久化,不因服务重启丢失。
 *
 * Records the various status events Sumsub returns for a given KYT/Travel Rule transaction —
 * webhook pushes, manual status queries, manual approve(GREEN)/reject(RED), WebSDK verification
 * link generation — so compliance staff can retrace a transaction's full status history from the
 * admin panel. Unlike tr-event-log.js (an in-process, in-memory ring buffer of the last 50
 * webhooks overall, not scoped per transaction, lost on restart), this table is queryable by
 * kyt_txn_id/txn_id and persisted to disk, surviving service restarts.
 *
 * 写入采用与 direct-submission-service.js / applicant-persistence-service.js 相同的 fail-open
 * 约定:数据库不可用或写入/查询失败时静默降级(console.warn),不影响调用方的主流程。
 * Writes follow the same fail-open convention as direct-submission-service.js /
 * applicant-persistence-service.js: unavailable database or write/query failures degrade silently
 * (console.warn), never affecting the caller's main flow.
 */
const dbClient = require('./db-client');

/**
 * 记录一条状态事件。
 * @param {object} params
 * @param {string} params.kytTxnId - Sumsub 分配的 KYT/TR 记录 ID(必填,用作主要查询键)
 * @param {string} [params.txnId] - 调用方自定义 txnId(data.txnId),若已知一并记录方便按外部 ID 反查
 * @param {string} [params.env] - 'sandbox' | 'production'
 * @param {string} params.eventType - 'webhook' | 'status_query' | 'approve' | 'reject' | 'websdk_link'
 * @param {string} [params.webhookType] - 来源为 webhook 时,Sumsub payload.type 原始值
 * @param {string} [params.reviewStatus] - 本次事件对应的 reviewStatus / webhook 类型
 * @param {string} [params.reviewAnswer] - 'GREEN' | 'RED'(若适用)
 * @param {object} [params.rawPayload] - 原始 webhook payload / API 响应,完整落盘供排查
 */
async function record({ kytTxnId, txnId, env, eventType, webhookType, reviewStatus, reviewAnswer, rawPayload }) {
  if (!dbClient.isConfigured()) return;
  if (!kytTxnId) {
    console.warn('[TR Status Events] 缺少 kytTxnId,跳过记录');
    return;
  }
  try {
    await dbClient.query(
      `INSERT INTO travel_rule_status_events
         (kyt_txn_id, txn_id, env, event_type, webhook_type, review_status, review_answer, raw_payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        kytTxnId, txnId || null, env || null, eventType,
        webhookType || null, reviewStatus || null, reviewAnswer || null,
        JSON.stringify(rawPayload || null),
      ]
    );
  } catch (e) {
    console.warn('[TR Status Events] 写入失败:', e.message);
  }
}

/**
 * 查询某笔交易的状态事件历史(按 kytTxnId 或 txnId 任一命中即返回,时间倒序)。
 * Queries a transaction's status-event history (matches on either kytTxnId or txnId, newest first).
 */
async function listByTxn({ kytTxnId, txnId, limit = 50 } = {}) {
  if (!dbClient.isConfigured()) return [];

  const conditions = [];
  const params = [];
  if (kytTxnId) { params.push(kytTxnId); conditions.push(`kyt_txn_id = $${params.length}`); }
  if (txnId)    { params.push(txnId);    conditions.push(`txn_id = $${params.length}`); }
  if (!conditions.length) return [];
  params.push(limit);

  try {
    const result = await dbClient.query(
      `SELECT id, kyt_txn_id, txn_id, env, event_type, webhook_type, review_status, review_answer,
              raw_payload, created_at
       FROM travel_rule_status_events
       WHERE ${conditions.join(' OR ')}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[TR Status Events] 查询失败:', e.message);
    return [];
  }
}

module.exports = { record, listByTxn };
