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
 * 记录一条状态事件。每次调用都是一条新 INSERT，不覆盖已有行——同一笔交易的完整状态变化历史
 * （包括同一 kytTxnId 收到的每一次 webhook 重推）都各自留痕，供"TR实时监控"面板逐条展示。
 * Each call is a fresh INSERT, never an update — every status change for a transaction (including
 * every redelivery of the same webhook for the same kytTxnId) leaves its own row, so the "TR
 * real-time monitor" panel can show them one by one.
 * @param {object} params
 * @param {string} params.kytTxnId - Sumsub 分配的 KYT/TR 记录 ID(必填,用作主要查询键)
 * @param {string} [params.txnId] - 调用方自定义 txnId(data.txnId),若已知一并记录方便按外部 ID 反查
 * @param {string} [params.env] - 'sandbox' | 'production'
 * @param {string} params.eventType - 'webhook' | 'status_query' | 'approve' | 'reject' | 'websdk_link'
 * @param {string} [params.webhookType] - 来源为 webhook 时,Sumsub payload.type 原始值
 * @param {string} [params.reviewStatus] - 本次事件对应的 reviewStatus / webhook 类型
 * @param {string} [params.reviewAnswer] - 'GREEN' | 'RED'(若适用)
 * @param {object} [params.rawPayload] - 原始 webhook payload / API 响应,完整落盘供排查
 * @param {string} [params.applicantId] - Sumsub applicantId(若已知)
 * @param {string} [params.fbTxnId] - 我方 Fireblocks 交易 ID / 提交时植入的 txnId 回显(若已知；手动测试面板产生的是合成 txnId，不是真实 Fireblocks 交易)
 * @param {string} [params.direction] - 'in' | 'out'(若已知)
 * @param {string} [params.travelRuleStatus] - travelRuleInfo.status 子状态(若已知)
 */
async function record({
  kytTxnId, txnId, env, eventType, webhookType, reviewStatus, reviewAnswer, rawPayload,
  applicantId, fbTxnId, direction, travelRuleStatus,
}) {
  if (!dbClient.isConfigured()) return;
  if (!kytTxnId) {
    console.warn('[TR Status Events] 缺少 kytTxnId,跳过记录');
    return;
  }
  try {
    await dbClient.query(
      `INSERT INTO travel_rule_status_events
         (kyt_txn_id, txn_id, env, event_type, webhook_type, review_status, review_answer, raw_payload,
          applicant_id, fb_txn_id, direction, travel_rule_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        kytTxnId, txnId || null, env || null, eventType,
        webhookType || null, reviewStatus || null, reviewAnswer || null,
        JSON.stringify(rawPayload || null),
        applicantId || null, fbTxnId || null, direction || null, travelRuleStatus || null,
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

/**
 * "TR实时监控"面板用——按方向/webhook类型/各类 ID 筛选，分页浏览全量状态事件（不局限于单笔交易）。
 * 每页最多 50 条，与 listByTxn() 的区别：后者按单笔交易(kytTxnId/txnId)查完整历史，前者是跨交易的
 * 全量事件流，用于监控全局。
 * For the "TR real-time monitor" panel — paginated browsing of the full status-event stream across
 * all transactions, filterable by direction/webhook type/various IDs. Capped at 50 per page.
 * Distinct from listByTxn(): that queries one transaction's (kytTxnId/txnId) full history; this is
 * the cross-transaction event stream used for overall monitoring.
 *
 * 只追踪真正的 Travel Rule 业务记录——用户明确要求这个监控面板不应该展示任意从 Sumsub 传入的
 * webhook（本表本来是给所有带 kytTxnId 的 webhook 落库的通用表，跟 Travel Rule 无关的 KYC 类
 * KYT 事件也会被记进来，见 travel_rule_status_events 表头注释）。
 *
 * 2026-08-22 两轮修正，最终按来源分开要求：
 *   1) 先按 kytTxnType='travelRule' 排除 KYC 等无关 KYT 事件（详见下方）；
 *   2) 剩下的记录里，手动补单（direct_/manual_in_ 前缀）只需满足条件1即可——它天生没有真实
 *      Fireblocks 交易，不能再拿"有没有 fbTxnId"卡它；自动化出入金的记录则必须同时在
 *      travel_rule_fireblocks_transactions 里能查到对应的 tr_txn_id，作为"这条记录确实是真实
 *      Fireblocks 交易触发的"这一判断的校验——不能因为某条记录自称 travelRule 就直接采信，
 *      对自动化来源要求两个信号都对得上。
 * 判断"是不是手动补单"复用了历史数据清理时验证过的同一条规则：payload.kytDataTxnId 前缀是
 * direct_（手动出金 direct-submit）或 manual_in_（手动入金 StepB）——这两个前缀是我们自己代码里
 * 写死生成的（direct-submission-service.js / tr-routes.js 的 /txns/inbound），不会跟真实
 * Fireblocks 交易 ID（UUID 格式）撞车。
 *
 * Only tracks genuine Travel Rule business records — the user explicitly required this panel not
 * surface arbitrary Sumsub webhooks (the underlying table is a general-purpose sink for every
 * kytTxnId-bearing webhook, including KYC-flow KYT events unrelated to Travel Rule — see the header
 * comment on travel_rule_status_events).
 *
 * Two correction rounds on 2026-08-22, settling on a source-specific requirement:
 *   1) First excludes KYC and other irrelevant KYT events via kytTxnType='travelRule' (below);
 *   2) Among what remains, manual backfill (direct_/manual_in_ prefix) only needs to satisfy
 *      condition 1 — it inherently has no real Fireblocks transaction, so it can no longer be
 *      gated on "does an fbTxnId exist"; automated outbound/inbound records must additionally have
 *      a matching tr_txn_id in travel_rule_fireblocks_transactions, as verification that the
 *      record was genuinely produced by a real Fireblocks transaction — a record claiming to be
 *      travelRule isn't taken on faith alone for the automated source, both signals must agree.
 * "Is this manual backfill" reuses the same rule already validated during the historical data
 * cleanup: payload.kytDataTxnId prefixed with direct_ (manual outbound direct-submit) or
 * manual_in_ (manual inbound Step B) — both prefixes are hardcoded in our own code
 * (direct-submission-service.js / tr-routes.js's /txns/inbound) and can't collide with a real
 * Fireblocks transaction ID (UUID format).
 */
async function listFiltered({
  direction, webhookType, kytTxnId, applicantId, fbTxnId, txnId, env, limit = 50, offset = 0,
} = {}) {
  if (!dbClient.isConfigured()) return { items: [], total: 0 };

  const conditions = [];
  const params = [];
  const add = (col, val, exact = false) => {
    if (!val) return;
    params.push(exact ? val : `%${val}%`);
    conditions.push(`${col} ${exact ? '=' : 'ILIKE'} $${params.length}`);
  };
  add('e.direction', direction, true);
  add('e.webhook_type', webhookType, true);
  add('e.env', env, true);
  add('e.kyt_txn_id', kytTxnId);
  add('e.applicant_id', applicantId);
  add('e.fb_txn_id', fbTxnId);
  add('e.txn_id', txnId);
  const where = conditions.length ? `AND ${conditions.join(' AND ')}` : '';
  const cappedLimit = Math.min(parseInt(limit) || 50, 50);
  const fromJoin = `FROM travel_rule_status_events e
                     WHERE e.kyt_txn_id IN (
                       SELECT DISTINCT kyt_txn_id FROM travel_rule_status_events
                       WHERE raw_payload->>'kytTxnType' = 'travelRule'
                     )
                     AND (
                       e.kyt_txn_id IN (
                         SELECT DISTINCT kyt_txn_id FROM travel_rule_status_events
                         WHERE raw_payload->>'kytDataTxnId' LIKE 'direct_%'
                            OR raw_payload->>'kytDataTxnId' LIKE 'manual_in_%'
                       )
                       OR e.kyt_txn_id IN (
                         SELECT tr_txn_id FROM travel_rule_fireblocks_transactions WHERE tr_txn_id IS NOT NULL
                       )
                       -- 对手方 VASP 主动发起的 Incoming Transfer Request 预检本来不算"本项目发起"，
                       -- 但一旦这笔预检真的促成了一笔真实入账（tr-application-notify-service.js 的
                       -- notifyInboundPrecheckReleased() 落的这个专属 event_type），就不再是噪音，
                       -- 而是一笔有真实资金变动的入金记录，需要在监控面板里可见——这行一旦写入，
                       -- 同一 kyt_txn_id 下更早的 applicantKytTxnCreated/Approved 等原始 webhook 记录
                       -- 也会一并变为可见，形成这笔预检从发起到放行的完整时间线。
                       -- A counterparty-VASP-initiated Incoming Transfer Request precheck doesn't
                       -- count as "initiated by this project" on its own, but once it actually results
                       -- in a real deposit being released (the dedicated event_type written by
                       -- notifyInboundPrecheckReleased() in tr-application-notify-service.js), it's no
                       -- longer noise — it's an inbound record with real funds movement, and needs to
                       -- be visible on the monitor panel. Once this row exists, the earlier raw
                       -- applicantKytTxnCreated/Approved webhook rows under the same kyt_txn_id become
                       -- visible too, forming the full timeline from precheck to release.
                       OR e.kyt_txn_id IN (
                         SELECT DISTINCT kyt_txn_id FROM travel_rule_status_events
                         WHERE event_type = 'inbound_precheck_released'
                       )
                     )
                     -- notify_created/notify_approved/notify_onhold/notify_rejected 是
                     -- tr-application-notify-service.js 的内部去重标记行，没有 webhook_type/raw_payload，
                     -- 纯粹是给自己用的簿记，不是 Sumsub 送来的状态事件，监控面板不展示
                     -- notify_created/notify_approved/notify_onhold/notify_rejected are internal dedup
                     -- marker rows written by tr-application-notify-service.js — no webhook_type/raw_payload,
                     -- pure internal bookkeeping, not a Sumsub-originated status event, excluded from the panel
                     AND e.event_type NOT LIKE 'notify_%'
                     ${where}`;

  try {
    const [rows, countRows] = await Promise.all([
      dbClient.query(
        `SELECT e.id, e.kyt_txn_id, e.txn_id, e.env, e.event_type, e.webhook_type, e.review_status,
                e.review_answer, e.applicant_id, e.fb_txn_id, e.direction, e.travel_rule_status,
                e.raw_payload, e.created_at
         ${fromJoin}
         ORDER BY e.id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, cappedLimit, parseInt(offset) || 0]
      ),
      dbClient.query(`SELECT COUNT(*) ${fromJoin}`, params),
    ]);
    return { items: rows.rows, total: parseInt(countRows.rows[0].count, 10) };
  } catch (e) {
    console.warn('[TR Status Events] 筛选查询失败:', e.message);
    return { items: [], total: 0 };
  }
}

module.exports = { record, listByTxn, listFiltered };
