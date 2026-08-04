'use strict';
/**
 * 上下分功能的持久化服务：入金审核记录、冻结台账、出金请求台账。
 * 与 fb-transaction-persistence-service.js / company-client-persistence-service.js 相同约定：
 * 数据库不可用/未配置时一律静默跳过或返回空结果（console.warn），绝不影响 Fireblocks webhook 主流程。
 *
 * Persistence service for the top-up/withdraw feature: deposit review records, the balance-hold
 * ledger, and the withdraw-request ledger. Same convention as fb-transaction-persistence-service.js /
 * company-client-persistence-service.js: silently skip or return empty results when the database is
 * unavailable/unconfigured (console.warn) — must never affect the main Fireblocks webhook flow.
 */
const dbClient = require('./db-client');

const DEPOSIT_COLUMNS = `id, fb_txn_id, workspace_id, vault_account_id, asset_address, amount, currency_code,
  crypto_chain, memo, customer_ref_id, integral_customer_id, status, decided_by, decided_at,
  reject_reason, integral_credit_result, created_at`;

const WITHDRAW_COLUMNS = `id, workspace_id, vault_account_id, asset_id, destination_address, amount, memo,
  integral_customer_id, hold_id, status, fb_txn_id, requested_by, error_message, created_at, updated_at, completed_at`;

// ── 入金审核记录 ──────────────────────────────────────────
// ── Deposit review records ──────────────────────────────────────────

async function createDepositRecord(entry) {
  if (!dbClient.isConfigured()) return null;
  try {
    const result = await dbClient.query(
      `INSERT INTO travel_rule_deposit_records
         (fb_txn_id, workspace_id, vault_account_id, asset_address, amount, currency_code, crypto_chain, memo, customer_ref_id, integral_customer_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (fb_txn_id) DO NOTHING
       RETURNING ${DEPOSIT_COLUMNS}`,
      [entry.fbTxnId, entry.workspaceId || null, entry.vaultAccountId || null, entry.assetAddress || null,
       entry.amount, entry.currencyCode || null, entry.cryptoChain || null, entry.memo || null,
       entry.customerRefId || null, entry.integralCustomerId || null]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Balance Ops Persist] createDepositRecord 失败 (fbTxnId=${entry.fbTxnId}):`, e.message);
    return null;
  }
}

async function listDepositRecords({ status, limit = 100 } = {}) {
  if (!dbClient.isConfigured()) return [];
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };
  if (status) conditions.push(`status = ${push(status)}`);
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(parseInt(limit) || 100, 1), 500);

  try {
    const result = await dbClient.query(
      `SELECT d.*, c.label AS integral_customer_label, c.integral_customer_id AS integral_customer_ref
       FROM travel_rule_deposit_records d
       LEFT JOIN travel_rule_integral_customers c ON c.id = d.integral_customer_id
       ${where}
       ORDER BY d.created_at DESC LIMIT ${push(safeLimit)}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Balance Ops Persist] listDepositRecords 失败:', e.message);
    return [];
  }
}

async function getDepositRecord(id) {
  if (!dbClient.isConfigured()) return null;
  const result = await dbClient.query(`SELECT ${DEPOSIT_COLUMNS} FROM travel_rule_deposit_records WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

/** 审核决定：仅当当前状态为 pending_review 时才会更新成功（避免重复审核），返回更新后的行，未命中返回 null。 */
/** Review decision: only succeeds when the current status is pending_review (prevents double-review); returns the updated row, or null on no match. */
async function decideDepositRecord(id, { status, decidedBy, rejectReason, integralCreditResult } = {}) {
  const result = await dbClient.query(
    `UPDATE travel_rule_deposit_records
     SET status = $2, decided_by = $3, decided_at = NOW(), reject_reason = $4, integral_credit_result = $5
     WHERE id = $1 AND status = 'pending_review'
     RETURNING ${DEPOSIT_COLUMNS}`,
    [id, status, decidedBy || null, rejectReason || null, integralCreditResult ? JSON.stringify(integralCreditResult) : null]
  );
  return result.rows[0] || null;
}

// ── 冻结台账 ──────────────────────────────────────────────
// ── Balance hold ledger ──────────────────────────────────────────────

async function createHold({ integralCustomerId, amount, currencyCode, withdrawRequestId }) {
  const result = await dbClient.query(
    `INSERT INTO travel_rule_integral_balance_holds (integral_customer_id, amount, currency_code, withdraw_request_id)
     VALUES ($1,$2,$3,$4)
     RETURNING id, integral_customer_id, amount, currency_code, status, withdraw_request_id, created_at`,
    [integralCustomerId, amount, currencyCode || null, withdrawRequestId || null]
  );
  return result.rows[0];
}

async function releaseHold(holdId) {
  if (!holdId) return;
  await dbClient.query(
    `UPDATE travel_rule_integral_balance_holds SET status = 'released', released_at = NOW() WHERE id = $1 AND status = 'open'`,
    [holdId]
  );
}

/** 该客户当前所有未释放冻结记录之和（可选按币种过滤），供计算可用余额使用。 */
/** Sum of that customer's currently-open holds (optionally filtered by currency), used to compute available balance. */
async function getOpenHoldsSum(integralCustomerId, currencyCode) {
  const conditions = [`integral_customer_id = $1`, `status = 'open'`];
  const params = [integralCustomerId];
  if (currencyCode) { params.push(currencyCode); conditions.push(`currency_code = $${params.length}`); }
  const result = await dbClient.query(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM travel_rule_integral_balance_holds WHERE ${conditions.join(' AND ')}`,
    params
  );
  return parseFloat(result.rows[0]?.total || 0);
}

// ── 出金请求台账 ──────────────────────────────────────────
// ── Withdraw request ledger ──────────────────────────────────────────

async function createWithdrawRequest(entry) {
  const result = await dbClient.query(
    `INSERT INTO travel_rule_withdraw_requests
       (workspace_id, vault_account_id, asset_id, destination_address, amount, memo, integral_customer_id, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING ${WITHDRAW_COLUMNS}`,
    [entry.workspaceId || null, entry.vaultAccountId, entry.assetId, entry.destinationAddress, entry.amount,
     entry.memo || null, entry.integralCustomerId || null, entry.requestedBy || null]
  );
  return result.rows[0];
}

async function getWithdrawRequest(id) {
  const result = await dbClient.query(`SELECT ${WITHDRAW_COLUMNS} FROM travel_rule_withdraw_requests WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

async function findWithdrawRequestByFbTxnId(fbTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId) return null;
  try {
    const result = await dbClient.query(`SELECT ${WITHDRAW_COLUMNS} FROM travel_rule_withdraw_requests WHERE fb_txn_id = $1`, [fbTxnId]);
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Balance Ops Persist] findWithdrawRequestByFbTxnId 失败 (fbTxnId=${fbTxnId}):`, e.message);
    return null;
  }
}

async function updateWithdrawRequest(id, updates = {}) {
  const fields = [];
  const params = [id];
  const push = (col, val) => { params.push(val); fields.push(`${col} = $${params.length}`); };

  if (updates.status !== undefined)        push('status', updates.status);
  if (updates.holdId !== undefined)        push('hold_id', updates.holdId);
  if (updates.fbTxnId !== undefined)       push('fb_txn_id', updates.fbTxnId);
  if (updates.errorMessage !== undefined)  push('error_message', updates.errorMessage);
  if (updates.completedAt !== undefined)   push('completed_at', updates.completedAt);
  if (!fields.length) return getWithdrawRequest(id);
  fields.push('updated_at = NOW()');

  const result = await dbClient.query(
    `UPDATE travel_rule_withdraw_requests SET ${fields.join(', ')} WHERE id = $1 RETURNING ${WITHDRAW_COLUMNS}`,
    params
  );
  return result.rows[0] || null;
}

async function listWithdrawRequests({ status, limit = 100 } = {}) {
  if (!dbClient.isConfigured()) return [];
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };
  if (status) conditions.push(`status = ${push(status)}`);
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(parseInt(limit) || 100, 1), 500);

  try {
    const result = await dbClient.query(
      `SELECT w.*, c.label AS integral_customer_label
       FROM travel_rule_withdraw_requests w
       LEFT JOIN travel_rule_integral_customers c ON c.id = w.integral_customer_id
       ${where}
       ORDER BY w.created_at DESC LIMIT ${push(safeLimit)}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Balance Ops Persist] listWithdrawRequests 失败:', e.message);
    return [];
  }
}

module.exports = {
  createDepositRecord, listDepositRecords, getDepositRecord, decideDepositRecord,
  createHold, releaseHold, getOpenHoldsSum,
  createWithdrawRequest, getWithdrawRequest, findWithdrawRequestByFbTxnId, updateWithdrawRequest, listWithdrawRequests,
};
