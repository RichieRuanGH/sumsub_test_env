'use strict';
/**
 * 入金 Travel Rule 预检请求持久化服务（对手方 VASP 主动发起的 Incoming Transfer Request）。
 * 覆盖 travel_rule_incoming_requests 表的读写，供 incoming-transfer-service.js 编排调用。
 * 数据库不可用/未配置时一律静默跳过（console.warn），约定与 applicant-persistence-service.js、
 * fb-transaction-persistence-service.js 一致。
 *
 * Inbound Travel Rule precheck request persistence service (counterparty-VASP-initiated Incoming
 * Transfer Request). Covers reads/writes to travel_rule_incoming_requests, called by
 * incoming-transfer-service.js for orchestration. Silently skipped when the database is
 * unavailable/not configured — same convention as applicant-persistence-service.js and
 * fb-transaction-persistence-service.js.
 */
const dbClient = require('./db-client');

/**
 * 写入/更新一条预检请求。ownership_status/tr_status 传 undefined 表示"本次不touch"
 * （例如 applicantKytTxnDataChanged 只想刷新钱包/needMasking 快照，不该把已确认的归属权状态冲回默认值）——
 * 用 SQL 里的 COALESCE($6/$7, 现有值) 而不是 EXCLUDED，是因为 EXCLUDED 取的是 INSERT VALUES 计算后的值
 * （已经被 COALESCE 成过默认值），无法再用来判断"调用方是否真的想更新这一列"。
 *
 * Writes/updates a precheck request row. Passing undefined for ownership_status/tr_status means
 * "don't touch this field on this call" (e.g. applicantKytTxnDataChanged only wants to refresh the
 * wallet/needMasking snapshot, and must not reset an already-confirmed ownership status back to its
 * default) — using COALESCE($6/$7, existing value) in SQL rather than EXCLUDED, because EXCLUDED
 * reflects the post-COALESCE INSERT VALUES (already defaulted), so it can no longer distinguish
 * "caller genuinely wants to update this column" from "caller left it unset".
 */
async function upsert(entry) {
  if (!dbClient.isConfigured() || !entry?.kytTxnId) return;
  const ownershipStatus = entry.ownershipStatus === undefined ? null : entry.ownershipStatus;
  const trStatus        = entry.trStatus        === undefined ? null : entry.trStatus;
  try {
    await dbClient.query(
      `INSERT INTO travel_rule_incoming_requests
         (kyt_txn_id, workspace_id, need_masking, destination_wallet, origin_wallet,
          ownership_status, tr_status, applicant_id, counterparty_info, env, updated_at)
       VALUES ($1,$2,$3,$4,$5, COALESCE($6,'pending_manual'), COALESCE($7,'created'), $8,$9,$10, NOW())
       ON CONFLICT (kyt_txn_id) DO UPDATE SET
         workspace_id       = COALESCE(EXCLUDED.workspace_id, travel_rule_incoming_requests.workspace_id),
         need_masking       = COALESCE(EXCLUDED.need_masking, travel_rule_incoming_requests.need_masking),
         destination_wallet = COALESCE(EXCLUDED.destination_wallet, travel_rule_incoming_requests.destination_wallet),
         origin_wallet      = COALESCE(EXCLUDED.origin_wallet, travel_rule_incoming_requests.origin_wallet),
         ownership_status   = COALESCE($6, travel_rule_incoming_requests.ownership_status),
         tr_status          = COALESCE($7, travel_rule_incoming_requests.tr_status),
         applicant_id       = COALESCE(EXCLUDED.applicant_id, travel_rule_incoming_requests.applicant_id),
         counterparty_info  = COALESCE(EXCLUDED.counterparty_info, travel_rule_incoming_requests.counterparty_info),
         updated_at         = NOW()`,
      [
        entry.kytTxnId,
        entry.workspaceId || null,
        entry.needMasking === undefined ? null : !!entry.needMasking,
        entry.destinationWallet || null,
        entry.originWallet || null,
        ownershipStatus,
        trStatus,
        entry.applicantId || null,
        entry.counterpartyInfo ? JSON.stringify(entry.counterpartyInfo) : null,
        entry.env || null,
      ]
    );
  } catch (e) {
    console.warn(`[Incoming Req Persist] 写入失败 (kytTxnId=${entry.kytTxnId}):`, e.message);
  }
}

/** 更新钱包归属权状态（人工复核确认/拒绝后调用） */
async function updateOwnership(kytTxnId, ownershipStatus, workspaceId) {
  if (!dbClient.isConfigured() || !kytTxnId) return;
  try {
    await dbClient.query(
      `UPDATE travel_rule_incoming_requests
       SET ownership_status = $2, workspace_id = COALESCE($3, workspace_id), updated_at = NOW()
       WHERE kyt_txn_id = $1`,
      [kytTxnId, ownershipStatus, workspaceId || null]
    );
  } catch (e) {
    console.warn(`[Incoming Req Persist] 更新归属权状态失败 (kytTxnId=${kytTxnId}):`, e.message);
  }
}

/** 更新 TR 结果状态（created/on_hold/approved/rejected） */
async function updateOutcome(kytTxnId, { trStatus, onHoldAt, approvedAt, rejectedAt } = {}) {
  if (!dbClient.isConfigured() || !kytTxnId) return;
  const fields = [];
  const params = [kytTxnId];
  const push = (col, val) => { params.push(val); fields.push(`${col} = $${params.length}`); };

  if (trStatus !== undefined)   push('tr_status', trStatus);
  if (onHoldAt !== undefined)   push('on_hold_at', onHoldAt || null);
  if (approvedAt !== undefined) push('approved_at', approvedAt || null);
  if (rejectedAt !== undefined) push('rejected_at', rejectedAt || null);
  if (!fields.length) return;
  fields.push('updated_at = NOW()');

  try {
    await dbClient.query(
      `UPDATE travel_rule_incoming_requests SET ${fields.join(', ')} WHERE kyt_txn_id = $1`,
      params
    );
  } catch (e) {
    console.warn(`[Incoming Req Persist] 更新结果状态失败 (kytTxnId=${kytTxnId}):`, e.message);
  }
}

/** 命中真实 Fireblocks 入金交易后回填关联 */
async function markMatched(kytTxnId, fbTxnId) {
  if (!dbClient.isConfigured() || !kytTxnId) return;
  try {
    await dbClient.query(
      `UPDATE travel_rule_incoming_requests SET matched_fb_txn_id = $2, updated_at = NOW() WHERE kyt_txn_id = $1`,
      [kytTxnId, fbTxnId]
    );
  } catch (e) {
    console.warn(`[Incoming Req Persist] 回填 matched_fb_txn_id 失败 (kytTxnId=${kytTxnId}):`, e.message);
  }
}

/**
 * 按双方钱包地址查找未消费（matched_fb_txn_id IS NULL）的最新一条预检记录。
 * Fireblocks 真实入金到达时用此函数判断是否命中已有预检、以及命中后应放行还是冻结。
 * Looks up the most recent unconsumed (matched_fb_txn_id IS NULL) precheck record by both wallet
 * addresses. Used when a real Fireblocks inbound transaction arrives, to decide whether it matches
 * an existing precheck and whether it should be released or frozen.
 */
async function findMatch({ fromWallet, toWallet }) {
  if (!dbClient.isConfigured() || !fromWallet || !toWallet) return null;
  try {
    const result = await dbClient.query(
      `SELECT kyt_txn_id, workspace_id, ownership_status, tr_status, applicant_id, env
       FROM travel_rule_incoming_requests
       WHERE destination_wallet = $1 AND origin_wallet = $2 AND matched_fb_txn_id IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [toWallet, fromWallet]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn('[Incoming Req Persist] findMatch 查询失败:', e.message);
    return null;
  }
}

/** 组装 list()/count() 共用的 WHERE 条件 */
/** Builds the WHERE conditions shared by list()/count() */
function buildIncomingReqFilter({ ownershipStatus, trStatus, workspaceId, env, q }) {
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };
  if (ownershipStatus) conditions.push(`ownership_status = ${push(ownershipStatus)}`);
  if (trStatus)        conditions.push(`tr_status = ${push(trStatus)}`);
  if (workspaceId)      conditions.push(`workspace_id = ${push(workspaceId)}`);
  if (env)              conditions.push(`env = ${push(env)}`);
  if (q) {
    // 覆盖 kytTxnId / 双方钱包地址 / Sumsub applicantId，充当「客户」模糊搜索
    // Covers kytTxnId / both wallet addresses / Sumsub applicantId, doubles as a fuzzy "customer" search
    const p = push(`%${q}%`);
    conditions.push(`(kyt_txn_id ILIKE ${p} OR destination_wallet ILIKE ${p} OR origin_wallet ILIKE ${p} OR applicant_id ILIKE ${p})`);
  }
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params, push };
}

/** 查询预检队列列表，供前端「入金预检队列」面板 + 「TR记录」页展示 */
async function list({ ownershipStatus, trStatus, workspaceId, env, q, limit = 50, offset = 0 } = {}) {
  if (!dbClient.isConfigured()) return [];
  const { where, params, push } = buildIncomingReqFilter({ ownershipStatus, trStatus, workspaceId, env, q });
  const safeLimit  = Math.min(Math.max(parseInt(limit) || 50, 1), 200);
  const safeOffset = Math.max(parseInt(offset) || 0, 0);

  try {
    const result = await dbClient.query(
      `SELECT kyt_txn_id, workspace_id, need_masking, destination_wallet, origin_wallet,
              ownership_status, tr_status, applicant_id, counterparty_info,
              on_hold_at, approved_at, rejected_at, matched_fb_txn_id, env, created_at, updated_at
       FROM travel_rule_incoming_requests
       ${where}
       ORDER BY created_at DESC
       LIMIT ${push(safeLimit)} OFFSET ${push(safeOffset)}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Incoming Req Persist] 查询列表失败:', e.message);
    return [];
  }
}

/** 统计符合同一组筛选条件的总行数，供前端分页展示「共 N 页」 */
/** Counts rows matching the same filter set, for the frontend's "N pages total" pagination display */
async function count({ ownershipStatus, trStatus, workspaceId, env, q } = {}) {
  if (!dbClient.isConfigured()) return 0;
  const { where, params } = buildIncomingReqFilter({ ownershipStatus, trStatus, workspaceId, env, q });
  try {
    const result = await dbClient.query(`SELECT COUNT(*) FROM travel_rule_incoming_requests ${where}`, params);
    return parseInt(result.rows[0].count, 10);
  } catch (e) {
    console.warn('[Incoming Req Persist] 统计总数失败:', e.message);
    return 0;
  }
}

/** 按 kytTxnId 查询单条记录是否存在（用于区分"我方自主创建" vs "对手方发起"） */
async function exists(kytTxnId) {
  if (!dbClient.isConfigured() || !kytTxnId) return false;
  try {
    const result = await dbClient.query(
      `SELECT 1 FROM travel_rule_incoming_requests WHERE kyt_txn_id = $1 LIMIT 1`,
      [kytTxnId]
    );
    return result.rows.length > 0;
  } catch (e) {
    return false;
  }
}

module.exports = { upsert, updateOwnership, updateOutcome, markMatched, findMatch, list, count, exists };
