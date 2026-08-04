'use strict';
/**
 * 出金 Travel Rule 自动化监控日志持久化服务（travel_rule_automation_events）。
 * 供 company-outbound-service.js 编排调用，是新监控页面（GET /api/company-clients/automation-events）
 * 的唯一数据源。scenario 字段为后续三个自动化场景预留，本次只写入 'company_out_company'。
 *
 * 数据库不可用/未配置时一律静默跳过（console.warn），绝不影响 Fireblocks webhook 主流程或
 * Sumsub webhook 处理链路——约定与 incoming-request-persistence-service.js 一致。
 *
 * Persistence service for the outbound Travel Rule automation monitoring log
 * (travel_rule_automation_events). Called by company-outbound-service.js for orchestration; the
 * sole data source for the new monitoring page (GET /api/company-clients/automation-events). The
 * scenario column is reserved for the three remaining automation scenarios — this change only
 * writes 'company_out_company'.
 *
 * Silently skipped (console.warn) when the database is unavailable/not configured — never affects
 * the main Fireblocks webhook flow or the Sumsub webhook handling chain, same convention as
 * incoming-request-persistence-service.js.
 */
const dbClient = require('./db-client');

const EVENT_COLUMNS = `id, scenario, fb_txn_id, company_client_id, sumsub_applicant_id,
  from_wallet, to_wallet, amount, currency_code, match_status, tr_txn_id, tr_outcome,
  email_sent, email_to, error_message, created_at, updated_at`;

/** 记录一条自动化事件（每次 tryHandle 命中登记客户后都会调用一次） */
/** Records one automation event (called once every time tryHandle matches a registered client) */
async function recordEvent(entry) {
  if (!dbClient.isConfigured()) {
    console.warn(`[Automation Event Persist] 数据库未配置，跳过写入 (fbTxnId=${entry.fbTxnId})`);
    return null;
  }
  try {
    const result = await dbClient.query(
      `INSERT INTO travel_rule_automation_events
         (scenario, fb_txn_id, company_client_id, sumsub_applicant_id, from_wallet, to_wallet,
          amount, currency_code, match_status, tr_txn_id, email_sent, email_to, error_message)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING ${EVENT_COLUMNS}`,
      [
        entry.scenario || 'company_out_company',
        entry.fbTxnId || null,
        entry.companyClientId || null,
        entry.sumsubApplicantId || null,
        entry.fromWallet || null,
        entry.toWallet || null,
        entry.amount ?? null,
        entry.currencyCode || null,
        entry.matchStatus || null,
        entry.trTxnId || null,
        !!entry.emailSent,
        entry.emailTo || null,
        entry.errorMessage || null,
      ]
    );
    return result.rows[0];
  } catch (e) {
    console.warn(`[Automation Event Persist] 写入失败 (fbTxnId=${entry.fbTxnId}):`, e.message);
    return null;
  }
}

/** 按 trTxnId 只读查询一条事件（供 unhosted-wallet-service.js 判断该笔 TR 是否属于本场景、并解析 company_client_id） */
/** Read-only lookup by trTxnId (used by unhosted-wallet-service.js to determine whether a TR belongs to this scenario, and to resolve company_client_id) */
async function getByTrTxnId(trTxnId) {
  if (!dbClient.isConfigured() || !trTxnId) return null;
  try {
    const result = await dbClient.query(
      `SELECT ${EVENT_COLUMNS} FROM travel_rule_automation_events WHERE tr_txn_id = $1 ORDER BY updated_at DESC LIMIT 1`,
      [trTxnId]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Automation Event Persist] getByTrTxnId 查询失败 (trTxnId=${trTxnId}):`, e.message);
    return null;
  }
}

/**
 * 分支2(WebSDK 兜底)场景下，登记事件时(company-outbound-service.js 的 tryHandle())尚不知道
 * trTxnId——Sumsub KYT 记录要等用户完成 WebSDK 验证后才会生成。这是它第一次可知的时刻(收到
 * applicantKytTxnCreated webhook 时)，由 tr-hash-sync-service.js 的
 * handleApplicantKytTxnCreatedWebhook() 按 fbTxnId 调用此函数补全。若不补全，后续
 * applicantKytTxnApproved/Rejected 到达时 updateOutcomeByTrTxnId() 会因 tr_txn_id 恒为 NULL
 * 而永远匹配不到这一行，导致监控面板的 tr_outcome 永远卡在 'pending'。
 * 只在 tr_txn_id 尚为空时才写入(IS NULL 条件)，避免覆盖分支1(全自动，创建时已知 trTxnId)的既有值。
 *
 * In the Branch 2 (WebSDK fallback) scenario, trTxnId isn't known yet when the event is recorded
 * (company-outbound-service.js's tryHandle()) — the Sumsub KYT record isn't generated until the
 * user completes the WebSDK verification. This is the first moment it becomes known (when the
 * applicantKytTxnCreated webhook arrives), called by tr-hash-sync-service.js's
 * handleApplicantKytTxnCreatedWebhook() via fbTxnId. Without this backfill, when
 * applicantKytTxnApproved/Rejected later arrives, updateOutcomeByTrTxnId() can never match this row
 * (tr_txn_id is permanently NULL), leaving the monitoring panel's tr_outcome stuck at 'pending'
 * forever. Only writes when tr_txn_id is still empty (IS NULL guard), so it never overwrites
 * Branch 1's (fully-automated, trTxnId already known at creation time) existing value.
 */
async function updateTrTxnIdByFbTxnId(fbTxnId, trTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId || !trTxnId) return null;
  try {
    const result = await dbClient.query(
      `UPDATE travel_rule_automation_events SET tr_txn_id = $2, updated_at = NOW()
       WHERE fb_txn_id = $1 AND tr_txn_id IS NULL
       RETURNING ${EVENT_COLUMNS}`,
      [fbTxnId, trTxnId]
    );
    if (result.rows[0]) {
      console.log(`[Automation Event Persist] 已补全 tr_txn_id (fbTxnId=${fbTxnId}, trTxnId=${trTxnId})`);
    }
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Automation Event Persist] 补全 tr_txn_id 失败 (fbTxnId=${fbTxnId}):`, e.message);
    return null;
  }
}

/** Sumsub applicantKytTxnApproved/Rejected webhook 回传后按 trTxnId 更新最终结果 */
/** Updates the final outcome by trTxnId after the Sumsub applicantKytTxnApproved/Rejected webhook fires */
async function updateOutcomeByTrTxnId(trTxnId, { trOutcome, emailSent, emailTo } = {}) {
  if (!dbClient.isConfigured() || !trTxnId) return null;
  const fields = [];
  const params = [trTxnId];
  const push = (col, val) => { params.push(val); fields.push(`${col} = $${params.length}`); };

  if (trOutcome !== undefined) push('tr_outcome', trOutcome);
  if (emailSent !== undefined) push('email_sent', !!emailSent);
  if (emailTo !== undefined)   push('email_to', emailTo);
  if (!fields.length) return null;
  fields.push('updated_at = NOW()');

  try {
    const result = await dbClient.query(
      `UPDATE travel_rule_automation_events SET ${fields.join(', ')} WHERE tr_txn_id = $1 RETURNING ${EVENT_COLUMNS}`,
      params
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Automation Event Persist] 更新结果失败 (trTxnId=${trTxnId}):`, e.message);
    return null;
  }
}

/** 查询监控事件列表，供新监控面板展示 */
/** Queries the monitoring event list, for the new monitoring panel */
async function list({ scenario, matchStatus, trOutcome, companyClientId, limit = 100 } = {}) {
  if (!dbClient.isConfigured()) return [];
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };
  conditions.push(`scenario = ${push(scenario || 'company_out_company')}`);
  if (matchStatus)     conditions.push(`match_status = ${push(matchStatus)}`);
  if (trOutcome)        conditions.push(`tr_outcome = ${push(trOutcome)}`);
  if (companyClientId) conditions.push(`company_client_id = ${push(companyClientId)}`);
  const where = `WHERE ${conditions.join(' AND ')}`;
  const safeLimit = Math.min(Math.max(parseInt(limit) || 100, 1), 500);

  try {
    const result = await dbClient.query(
      `SELECT ${EVENT_COLUMNS} FROM travel_rule_automation_events ${where} ORDER BY created_at DESC LIMIT ${push(safeLimit)}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Automation Event Persist] 查询列表失败:', e.message);
    return [];
  }
}

module.exports = { recordEvent, getByTrTxnId, updateTrTxnIdByFbTxnId, updateOutcomeByTrTxnId, list };
