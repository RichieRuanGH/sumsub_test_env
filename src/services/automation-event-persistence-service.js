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

// 带客户展示信息（公司名/workspace）的列查询专用列表——在原 EVENT_COLUMNS 基础上加前缀 e.，
// 并 LEFT JOIN travel_rule_company_clients 取 company_info->>'companyName' 和
// fireblocks_workspace_id，供「TR记录」页展示客户名 + 支持按 workspace 过滤（events 表本身不存
// workspace_id，只能通过 company_client_id 反查）
// Column list for the client-display-enriched query — same as EVENT_COLUMNS with an e. prefix, plus
// a LEFT JOIN to travel_rule_company_clients for company_info->>'companyName' and
// fireblocks_workspace_id, so the "TR Records" page can show the client name and filter by
// workspace (the events table itself has no workspace_id column — it can only be resolved via
// company_client_id)
const EVENT_COLUMNS_WITH_CLIENT = `e.id, e.scenario, e.fb_txn_id, e.company_client_id, e.sumsub_applicant_id,
  e.from_wallet, e.to_wallet, e.amount, e.currency_code, e.match_status, e.tr_txn_id, e.tr_outcome,
  e.email_sent, e.email_to, e.error_message, e.created_at, e.updated_at,
  cc.company_info->>'companyName' AS company_client_name, cc.fireblocks_workspace_id AS workspace_id`;

/** 组装 list()/count() 共用的 WHERE 条件（company_client_id 别名统一按 e. 前缀，需 JOIN cc 时才有 workspace_id） */
/** Builds the WHERE conditions shared by list()/count() (company_client_id aliased under e.; workspace_id only exists once cc is joined) */
function buildEventFilter({ scenario, matchStatus, trOutcome, companyClientId, workspaceId }) {
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };
  conditions.push(`e.scenario = ${push(scenario || 'company_out_company')}`);
  if (matchStatus)     conditions.push(`e.match_status = ${push(matchStatus)}`);
  if (trOutcome)        conditions.push(`e.tr_outcome = ${push(trOutcome)}`);
  if (companyClientId) conditions.push(`e.company_client_id = ${push(companyClientId)}`);
  if (workspaceId)      conditions.push(`cc.fireblocks_workspace_id = ${push(workspaceId)}`);
  return { where: `WHERE ${conditions.join(' AND ')}`, params, push };
}

/** 查询监控事件列表，供新监控面板 + 「TR记录」页展示 */
/** Queries the monitoring event list, for the monitoring panel + the "TR Records" page */
async function list({ scenario, matchStatus, trOutcome, companyClientId, workspaceId, limit = 100, offset = 0 } = {}) {
  if (!dbClient.isConfigured()) return [];
  const { where, params, push } = buildEventFilter({ scenario, matchStatus, trOutcome, companyClientId, workspaceId });
  const safeLimit  = Math.min(Math.max(parseInt(limit) || 100, 1), 500);
  const safeOffset = Math.max(parseInt(offset) || 0, 0);

  try {
    const result = await dbClient.query(
      `SELECT ${EVENT_COLUMNS_WITH_CLIENT}
       FROM travel_rule_automation_events e
       LEFT JOIN travel_rule_company_clients cc ON cc.id = e.company_client_id
       ${where}
       ORDER BY e.created_at DESC
       LIMIT ${push(safeLimit)} OFFSET ${push(safeOffset)}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Automation Event Persist] 查询列表失败:', e.message);
    return [];
  }
}

/** 统计符合同一组筛选条件的总行数，供前端分页展示「共 N 页」 */
/** Counts rows matching the same filter set, for the frontend's "N pages total" pagination display */
async function count({ scenario, matchStatus, trOutcome, companyClientId, workspaceId } = {}) {
  if (!dbClient.isConfigured()) return 0;
  const { where, params } = buildEventFilter({ scenario, matchStatus, trOutcome, companyClientId, workspaceId });
  try {
    const result = await dbClient.query(
      `SELECT COUNT(*) FROM travel_rule_automation_events e
       LEFT JOIN travel_rule_company_clients cc ON cc.id = e.company_client_id
       ${where}`,
      params
    );
    return parseInt(result.rows[0].count, 10);
  } catch (e) {
    console.warn('[Automation Event Persist] 统计总数失败:', e.message);
    return 0;
  }
}

module.exports = { recordEvent, getByTrTxnId, updateTrTxnIdByFbTxnId, updateOutcomeByTrTxnId, list, count };
