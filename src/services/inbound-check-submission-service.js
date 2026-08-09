'use strict';
/**
 * 手动入金检查（After Deposit，无 beneficiaryTxnId 时使用）Step B 手动创建的持久化服务。
 * 对应 POST /api/tr/txns/inbound → trService.createInboundTravelRule()。这是"手动入金"唯一的
 * 官方入口（Step A 只是只读查询），与手动出金的"手动提交出金 Travel Rule 记录"卡片
 * （direct-submission-service.js → travel_rule_direct_submissions）是对称的一对——本文件的写法
 * 完全照抄那边：不管成功失败都尝试落一条库，fail-open，绝不影响提交本身的返回值/异常行为。
 *
 * Persistence service for manually-created inbound check submissions (After Deposit, used when
 * there's no beneficiaryTxnId) — Step B. Corresponds to POST /api/tr/txns/inbound ->
 * trService.createInboundTravelRule(). This is the only official "manual inbound" entry point (Step
 * A is a read-only query), symmetric with manual outbound's "manually submit an outbound Travel
 * Rule record" card (direct-submission-service.js -> travel_rule_direct_submissions) — this file's
 * approach is a direct copy of that one: a row is attempted regardless of success/failure, fail-open,
 * never affecting the submission's own return value/exception behavior.
 */
const dbClient = require('./db-client');

/** 提交一次后落库，不管成功失败（见文件头注释） */
/** Persists one submission attempt, regardless of success or failure (see file header comment) */
async function persistAttempt({ txnId, applicantId, beneficiaryExternalUserId, beneficiaryName, toWallet, fromWallet, amount, currencyCode, cryptoChain, paymentTxnId, env, requestBody, responseBody, success }) {
  if (!dbClient.isConfigured()) {
    console.warn('[Inbound Check Submission] 数据库未配置，跳过历史记录写入');
    return;
  }
  try {
    await dbClient.query(
      `INSERT INTO travel_rule_inbound_check_submissions
         (txn_id, applicant_id, beneficiary_external_user_id, beneficiary_name, to_wallet, from_wallet,
          amount, currency_code, crypto_chain, payment_txn_id, env, request_body, response_body, success)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        txnId, applicantId || null, beneficiaryExternalUserId, beneficiaryName || null, toWallet, fromWallet,
        amount, currencyCode || null, cryptoChain || null, paymentTxnId, env,
        JSON.stringify(requestBody), JSON.stringify(responseBody || null), success,
      ]
    );
  } catch (e) {
    console.warn('[Inbound Check Submission] 历史记录写入失败:', e.message);
  }
}

/** 组装 listSubmissions()/countSubmissions() 共用的 WHERE 条件 */
/** Builds the WHERE conditions shared by listSubmissions()/countSubmissions() */
function buildFilter({ env, success, beneficiaryExternalUserId }) {
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };
  if (env)     conditions.push(`env = ${push(env)}`);
  if (success !== undefined && success !== '') conditions.push(`success = ${push(success === true || success === 'true')}`);
  if (beneficiaryExternalUserId) conditions.push(`beneficiary_external_user_id ILIKE ${push(`%${beneficiaryExternalUserId}%`)}`);
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

/** 查询历史手动入金检查提交记录 */
/** Queries past manual inbound-check submission records */
async function listSubmissions({ env, success, beneficiaryExternalUserId, limit = 50, offset = 0 } = {}) {
  if (!dbClient.isConfigured()) return [];
  const { where, params } = buildFilter({ env, success, beneficiaryExternalUserId });
  const safeLimit  = Math.min(Math.max(parseInt(limit) || 50, 1), 200);
  const safeOffset = Math.max(parseInt(offset) || 0, 0);
  params.push(safeLimit, safeOffset);

  try {
    const result = await dbClient.query(
      `SELECT id, txn_id, applicant_id, beneficiary_external_user_id, beneficiary_name, to_wallet, from_wallet,
              amount, currency_code, crypto_chain, payment_txn_id, env, success, created_at
       FROM travel_rule_inbound_check_submissions ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Inbound Check Submission] 查询历史失败:', e.message);
    return [];
  }
}

/** 统计符合筛选条件的总行数，供前端分页展示「共 N 页」 */
/** Counts rows matching the filter, for the frontend's "N pages total" pagination display */
async function countSubmissions({ env, success, beneficiaryExternalUserId } = {}) {
  if (!dbClient.isConfigured()) return 0;
  const { where, params } = buildFilter({ env, success, beneficiaryExternalUserId });
  try {
    const result = await dbClient.query(`SELECT COUNT(*) FROM travel_rule_inbound_check_submissions ${where}`, params);
    return parseInt(result.rows[0].count, 10);
  } catch (e) {
    console.warn('[Inbound Check Submission] 统计总数失败:', e.message);
    return 0;
  }
}

/**
 * 把调用方自己提交时用的内部 txnId（manual_in_<timestamp>）翻译成 Sumsub 内部交易 ID（kytTxnId），
 * 供 tr-routes.js 的 resolveTxnId() 复用——与 direct-submission-service.js 的 resolveKytTxnId()
 * 同一个用途/同一种写法，见那边的详细注释。
 * Translates the caller's own internal txnId (manual_in_<timestamp>) into Sumsub's internal
 * transaction id (kytTxnId), reused by tr-routes.js's resolveTxnId() — same purpose/same approach as
 * direct-submission-service.js's resolveKytTxnId(), see that file for the detailed rationale.
 */
async function resolveKytTxnId(txnId, env) {
  if (!txnId || !dbClient.isConfigured()) return null;
  const conditions = ['txn_id = $1', 'success = true'];
  const params = [txnId];
  if (env) { params.push(env); conditions.push(`env = $${params.length}`); }

  try {
    const result = await dbClient.query(
      `SELECT response_body->>'id' AS kyt_txn_id
       FROM travel_rule_inbound_check_submissions
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT 1`,
      params
    );
    return result.rows[0]?.kyt_txn_id || null;
  } catch (e) {
    console.warn('[Inbound Check Submission] txnId 解析失败:', e.message);
    return null;
  }
}

module.exports = { persistAttempt, listSubmissions, countSubmissions, resolveKytTxnId };
