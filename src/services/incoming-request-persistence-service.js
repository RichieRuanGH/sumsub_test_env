'use strict';
/**
 * travel_rule_incoming_requests 表的只读查询服务（历史数据审计视图）。
 *
 * 这张表原本服务于 F-19「入金对手方预检」（Incoming Transfer Request）：对手方 VASP 在链上转账
 * 之前通过 Sumsub 网络主动发起 TR 数据交换，我方把这些记录镜像到本地，真实入金到达时按
 * 「发送方钱包 + 收款钱包」匹配，命中即决定放行或冻结。
 *
 * 2026-09-23 该流程整体停用，本文件只剩 list/count 两个只读查询。停用原因：
 *   1. 冗余——入金 After Deposit 流程第一步就是 trService.findInboundTxn()，直接按
 *      data.type=travelRule;data.info.direction=in 向 Sumsub 查这笔入金是否已有 TR 记录。
 *      对手方若真的发起过预检，那条记录就在 Sumsub 里，主动查询同样查得到并同样放行，
 *      本地镜像表提供不了额外信息。
 *   2. 有害——登记入口从不校验方向，出金记录会被一并登记，且双方钱包正好存反（我方发送地址
 *      存进 destination_wallet、对方接收地址存进 origin_wallet）。日后同一地址对的真实入金
 *      findMatch 恰好命中该出金行，导致误冻结（脏行未 approved）或误放行（脏行已 approved）。
 *      已发生过一次真实误冻结事故：邮件标题是 Inbound，正文 Direction 却是 OUT。
 *   3. 实测无效——历史 239 行里匹配到真实入金的为 0 条，归属权自动确认的为 0 条。
 * 表与数据保留作为审计痕迹，但不再参与任何放行/冻结决策，也不再有任何写入方。
 *
 * Read-only query service over travel_rule_incoming_requests (a historical audit view).
 *
 * The table originally backed F-19 "inbound counterparty precheck" (Incoming Transfer Request),
 * mirroring counterparty-initiated Sumsub records locally and matching real deposits against them
 * by wallet pair to decide release-or-freeze. That flow was retired on 2026-09-23 — it duplicated
 * what the After Deposit path's active Sumsub lookup already does, its registration path never
 * checked direction (so outbound records were mirrored in with both wallets inverted, causing one
 * real wrongful freeze), and across 239 historical rows it never once matched a real deposit. The
 * table and its rows are kept for the audit trail, but take part in no decision and have no writers.
 *
 * 数据库不可用/未配置时一律静默跳过（console.warn），约定与 applicant-persistence-service.js、
 * fb-transaction-persistence-service.js 一致。
 * Silently skipped when the database is unavailable/not configured — same convention as
 * applicant-persistence-service.js and fb-transaction-persistence-service.js.
 */
const dbClient = require('./db-client');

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

/** 查询历史预检记录列表，供前端「TR记录」页只读展示 */
/** Lists historical precheck rows for the frontend's read-only "TR records" panel */
async function list({ ownershipStatus, trStatus, workspaceId, env, q, limit = 50, offset = 0 } = {}) {
  if (!dbClient.isConfigured()) return [];
  const { where, params, push } = buildIncomingReqFilter({ ownershipStatus, trStatus, workspaceId, env, q });
  const safeLimit  = Math.min(Math.max(parseInt(limit) || 50, 1), 200);
  const safeOffset = Math.max(parseInt(offset) || 0, 0);

  try {
    const result = await dbClient.query(
      `SELECT kyt_txn_id, workspace_id, need_masking, destination_wallet, origin_wallet,
              ownership_status, tr_status, applicant_id, counterparty_info,
              on_hold_at, approved_at, rejected_at, matched_fb_txn_id, env,
              direction, record_type, created_at, updated_at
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

// 2026-09-23 已移除：upsert / updateOwnership / updateOutcome / markMatched / findMatch / exists。
// F-19 停用后不再有任何写入方；findMatch/exists 支撑的放行判断与流程排除也一并取消。
// Removed 2026-09-23: upsert, updateOwnership, updateOutcome, markMatched, findMatch, exists.
// With F-19 retired there are no writers left, and the release decisions and flow exclusions that
// findMatch/exists backed are gone with it.
module.exports = { list, count };
