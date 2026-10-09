'use strict';
/**
 * Fireblocks 交易持久化服务：把 handleTransactionCreated() 处理过的每一笔交易
 * （出金/入金、Travel Rule 状态、冻结/解冻状态）写入 travel_rule_fireblocks_transactions 表，
 * 提供跨进程重启的历史查询能力（此前这些信息只存在于 freeze-store.js 的 Map 和
 * fb-event-log.js 的环形缓冲区里，重启即丢失）。
 *
 * 与 applicant-persistence-service.js 相同约定：数据库不可用/未配置时一律静默跳过
 * （console.warn），绝不影响 Fireblocks/Sumsub 主流程；查询失败返回空数组，前端优雅降级。
 */
const dbClient = require('./db-client');

/** 交易创建/处理完成时写入一行（存在则整行覆盖更新，用同一个 txnId 视为同一笔交易的最新状态） */
async function upsert(entry) {
  if (!dbClient.isConfigured()) return;
  if (!entry?.txnId) return;

  try {
    await dbClient.query(
      `INSERT INTO travel_rule_fireblocks_transactions
         (txn_id, workspace_id, direction, action, amount, currency_code, crypto_chain,
          from_wallet, to_wallet, user_id, user_email, applicant_id, tr_txn_id, tr_status,
          frozen, frozen_at, unfrozen_at, email_sent, email_to, env, source, compliance_flag, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22, NOW())
       ON CONFLICT (txn_id) DO UPDATE SET
         workspace_id     = EXCLUDED.workspace_id,
         action           = EXCLUDED.action,
         tr_txn_id        = COALESCE(EXCLUDED.tr_txn_id, travel_rule_fireblocks_transactions.tr_txn_id),
         tr_status        = COALESCE(EXCLUDED.tr_status, travel_rule_fireblocks_transactions.tr_status),
         applicant_id     = COALESCE(EXCLUDED.applicant_id, travel_rule_fireblocks_transactions.applicant_id),
         frozen           = EXCLUDED.frozen,
         frozen_at        = COALESCE(EXCLUDED.frozen_at, travel_rule_fireblocks_transactions.frozen_at),
         email_sent       = EXCLUDED.email_sent OR travel_rule_fireblocks_transactions.email_sent,
         email_to         = COALESCE(EXCLUDED.email_to, travel_rule_fireblocks_transactions.email_to),
         compliance_flag  = EXCLUDED.compliance_flag OR travel_rule_fireblocks_transactions.compliance_flag,
         updated_at       = NOW()`,
      [
        entry.txnId,
        entry.workspaceId || null,
        entry.direction || 'out',
        entry.action || null,
        Number.isFinite(entry.amount) ? entry.amount : null,
        entry.currencyCode || null,
        entry.cryptoChain || null,
        entry.fromWallet || null,
        entry.toWallet || null,
        entry.userId || null,
        entry.userEmail || null,
        entry.applicantId || null,
        entry.trTxnId || null,
        entry.trStatus || null,
        !!entry.frozen,
        entry.frozenAt || null,
        entry.unfrozenAt || null,
        !!entry.emailSent,
        entry.emailTo || null,
        entry.env || null,
        entry.source || null,
        !!entry.complianceFlag,
      ]
    );
  } catch (e) {
    console.warn(`[FB Txn Persist] 写入失败 (txnId=${entry.txnId}):`, e.message);
  }
}

/**
 * 更新已有行的若干字段（通用局部更新：冻结/解冻/TR拒绝状态变化，以及分支2 WebSDK 场景下
 * Sumsub KYT 记录延后生成、trTxnId 需要事后补填这类场景，均复用同一个函数，不再各开一个）。
 * Updates a subset of fields on an existing row (a general partial-update helper: covers
 * freeze/unfreeze/TR-rejected state changes, and also the Branch 2 WebSDK scenario where the
 * Sumsub KYT record is generated later and trTxnId needs to be backfilled — both reuse this same
 * function rather than each getting a dedicated one).
 */
async function updateFreezeState(txnId, updates = {}) {
  if (!dbClient.isConfigured()) return;
  if (!txnId) return;

  const fields = [];
  const params = [txnId];
  const push = (col, val) => { params.push(val); fields.push(`${col} = $${params.length}`); };

  if (updates.frozen !== undefined)       push('frozen', !!updates.frozen);
  if (updates.frozenAt !== undefined)     push('frozen_at', updates.frozenAt || null);
  if (updates.unfrozenAt !== undefined)   push('unfrozen_at', updates.unfrozenAt || null);
  if (updates.trRejectedAt !== undefined) push('tr_rejected_at', updates.trRejectedAt || null);
  if (updates.trOnHoldAt !== undefined)   push('on_hold_at', updates.trOnHoldAt || null);
  if (updates.complianceFlag !== undefined) push('compliance_flag', !!updates.complianceFlag);
  if (updates.trTxnId !== undefined)      push('tr_txn_id', updates.trTxnId || null);
  if (updates.trStatus !== undefined)     push('tr_status', updates.trStatus || null);
  if (updates.travelRuleStatus !== undefined) push('travel_rule_status', updates.travelRuleStatus || null);
  if (!fields.length) return;
  fields.push('updated_at = NOW()');

  try {
    await dbClient.query(
      `UPDATE travel_rule_fireblocks_transactions SET ${fields.join(', ')} WHERE txn_id = $1`,
      params
    );
  } catch (e) {
    console.warn(`[FB Txn Persist] 更新冻结状态失败 (txnId=${txnId}):`, e.message);
  }
}

/**
 * 查询历史交易记录，供前端「交易记录查询」面板使用。
 * 数据库未配置或查询失败时返回空数组（前端据此展示"未配置数据库"提示，见路由层）。
 */
/** 组装 list()/count() 共用的 WHERE 条件，避免两处筛选逻辑走偏 */
/** Builds the WHERE conditions shared by list()/count(), so the two never drift out of sync */
function buildTxnFilter({ direction, frozen, env, workspaceId, q }) {
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };

  if (direction) conditions.push(`direction = ${push(direction)}`);
  if (frozen !== undefined && frozen !== '') conditions.push(`frozen = ${push(frozen === true || frozen === 'true')}`);
  if (env) conditions.push(`env = ${push(env)}`);
  if (workspaceId) conditions.push(`workspace_id = ${push(workspaceId)}`);
  if (q) {
    // 覆盖 txnId / 双方钱包地址 / 客户邮箱 / userId / Sumsub applicantId，方便按「客户」模糊搜索
    // Covers txnId / both wallet addresses / customer email / userId / Sumsub applicantId, so it
    // doubles as a fuzzy "customer" search
    const p = push(`%${q}%`);
    conditions.push(`(txn_id ILIKE ${p} OR from_wallet ILIKE ${p} OR to_wallet ILIKE ${p} OR user_email ILIKE ${p} OR user_id ILIKE ${p} OR applicant_id ILIKE ${p})`);
  }
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params, push };
}

async function list({ direction, frozen, env, workspaceId, q, limit = 50, offset = 0 } = {}) {
  if (!dbClient.isConfigured()) return [];

  const { where, params, push } = buildTxnFilter({ direction, frozen, env, workspaceId, q });
  const safeLimit  = Math.min(Math.max(parseInt(limit) || 50, 1), 200);
  const safeOffset = Math.max(parseInt(offset) || 0, 0);

  try {
    const result = await dbClient.query(
      `SELECT txn_id, workspace_id, direction, action, amount, currency_code, crypto_chain,
              from_wallet, to_wallet, user_id, user_email, applicant_id, tr_txn_id, tr_status,
              frozen, frozen_at, unfrozen_at, tr_rejected_at, on_hold_at, compliance_flag,
              travel_rule_status, email_sent, email_to, env, source, created_at, updated_at
       FROM travel_rule_fireblocks_transactions
       ${where}
       ORDER BY created_at DESC
       LIMIT ${push(safeLimit)} OFFSET ${push(safeOffset)}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[FB Txn Persist] 查询列表失败:', e.message);
    return [];
  }
}

/** 统计符合同一组筛选条件的总行数，供前端分页展示「共 N 页」 */
/** Counts rows matching the same filter set, for the frontend's "N pages total" pagination display */
async function count({ direction, frozen, env, workspaceId, q } = {}) {
  if (!dbClient.isConfigured()) return 0;
  const { where, params } = buildTxnFilter({ direction, frozen, env, workspaceId, q });
  try {
    const result = await dbClient.query(
      `SELECT COUNT(*) FROM travel_rule_fireblocks_transactions ${where}`, params
    );
    return parseInt(result.rows[0].count, 10);
  } catch (e) {
    console.warn('[FB Txn Persist] 统计总数失败:', e.message);
    return 0;
  }
}

/**
 * 按 Sumsub TR 记录 ID（tr_txn_id）反查交易行，供 unhosted-wallet-service.js 在收到
 * applicantKytOnHold 时解析出该笔出金交易原始的 user_id/user_email（用于发送钱包所有权验证邮件）。
 * 数据库未配置或查询失败时返回 null，调用方应据此静默跳过（不影响 webhook 主流程）。
 *
 * Looks up a transaction row by Sumsub TR record id (tr_txn_id), used by
 * unhosted-wallet-service.js when an applicantKytOnHold arrives, to resolve that outbound
 * transaction's original user_id/user_email (for sending the wallet-ownership verification
 * email). Returns null when the database is unconfigured or the query fails — callers should
 * silently skip (must not affect the webhook main flow).
 */
async function findByTrTxnId(trTxnId) {
  if (!dbClient.isConfigured() || !trTxnId) return null;
  try {
    const result = await dbClient.query(
      `SELECT txn_id, workspace_id, direction, user_id, user_email, applicant_id, from_wallet, to_wallet, amount, currency_code, env
       FROM travel_rule_fireblocks_transactions WHERE tr_txn_id = $1
       ORDER BY updated_at DESC LIMIT 1`,
      [trTxnId]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[FB Txn Persist] findByTrTxnId 查询失败 (trTxnId=${trTxnId}):`, e.message);
    return null;
  }
}

module.exports = { upsert, updateFreezeState, list, count, findByTrTxnId };
