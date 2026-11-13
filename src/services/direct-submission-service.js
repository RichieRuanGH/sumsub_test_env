'use strict';
/**
 * 出金 Travel Rule 直接提交服务（跳过 SDK，手动测试面板用）。
 * Outbound Travel Rule direct-submission service (skips the SDK, for the manual test panel).
 *
 * 对应 Sumsub POST /resources/applicants/-/kyt/txns/-/data?levelName=...——即 submitTravelRuleAutomated()
 * 已有的「已存在 applicant」路径 /resources/applicants/{applicantId}/kyt/txns/-/data 的姊妹端点，
 * 用 "-" 通配符代替真实 applicantId，供尚无 Sumsub Applicant 记录时使用；由于没有 applicant 可推断
 * KYC/KYB level，必须显式通过 levelName 查询参数指定。
 * Maps to Sumsub POST /resources/applicants/-/kyt/txns/-/data?levelName=... — the sibling endpoint of
 * submitTravelRuleAutomated()'s existing "applicant already exists" path
 * /resources/applicants/{applicantId}/kyt/txns/-/data, using the "-" wildcard in place of a real
 * applicantId for when no Sumsub Applicant record exists yet; since there's no applicant to infer a
 * KYC/KYB level from, one must be supplied explicitly via the levelName query parameter.
 *
 * 支持个人/公司四种发送方-受益人组合场景；不依赖预先创建的 Sumsub Applicant（applicant 身份
 * Supports the four individual/company sender-beneficiary combination scenarios; does not depend
 * 直接内联在请求体中），与本面板 Step 0 / Step 1（SDK 流程）完全独立。
 * on a pre-created Sumsub Applicant (its identity is inlined directly in the request body) — fully
 * independent from this panel's Step 0 / Step 1 (SDK flow).
 *
 * 每次提交（无论成功/失败）都会尝试写入 travel_rule_direct_submissions 表，供前端"历史记录"
 * Every submission (success or failure) is written to travel_rule_direct_submissions, so the
 * 下拉框一键回填；数据库不可用/未配置时静默降级（console.warn），不影响提交本身的返回值/异常行为。
 * frontend's "history" dropdown can auto-fill the form; database unavailability/misconfiguration
 * degrades silently (console.warn) and never affects the submission's own return value/exceptions.
 */
const { sumsubPost } = require('./sumsub-client');
const dbClient = require('./db-client');
const companyClientPersist = require('./company-client-persistence-service');
const levelSettings = require('./level-settings-service');
const trApplicationNotify = require('./tr-application-notify-service');
const { resolveAsset } = require('../../modules/src/_shared/asset-resolver');

/** 按 individual/company 类型组装身份字段（firstName/lastName 或 fullName，及其 En 变体） */
/** Assembles identity fields by individual/company type (firstName/lastName or fullName, plus their En variants) */
function buildIdentity(side) {
  const identity = { type: side.type === 'company' ? 'company' : 'individual' };
  if (identity.type === 'company') {
    if (side.fullName)   identity.fullName   = side.fullName;
    if (side.fullNameEn) identity.fullNameEn = side.fullNameEn;
    // registrationNumber/address.country 均为选填，与项目其余"公司"身份字段
    // （见 company-client-service.js 的 nameType/address.country/ceo 约定）保持同名一致，
    // 补全公司场景下 FATF Travel Rule 常见的注册信息，非 Sumsub 强制要求字段
    // Both registrationNumber and address.country are optional; kept consistent in naming with
    // this project's other "company" identity fields (see company-client-service.js's
    // nameType/address.country/ceo convention). Fills in the registration info commonly expected
    // for company-side FATF Travel Rule data — not fields Sumsub strictly requires
    if (side.registrationNumber) identity.registrationNumber = side.registrationNumber;
    if (side.addressCountry)     identity.address = { country: side.addressCountry };
  } else {
    if (side.firstName)   identity.firstName   = side.firstName;
    if (side.lastName)    identity.lastName    = side.lastName;
    if (side.firstNameEn) identity.firstNameEn = side.firstNameEn;
    if (side.lastNameEn)  identity.lastNameEn  = side.lastNameEn;
  }
  return identity;
}

/** 组装 POST /resources/applicants/-/kyt/txns/-/data 的完整请求体 */
/** Assembles the full request body for POST /resources/applicants/-/kyt/txns/-/data */
function buildRequestBody({ txnId, direction, applicant, counterparty, amount, currencyCode: rawCurrencyCode, cryptoChain: rawCryptoChain, contractAddress, sourceKey }) {
  // 表单里的币种/链可能是 Fireblocks assetId（预填/地址簿带出），请求体里统一用通用币种代码 + 链；
  // persistAttempt 仍记录用户提交的原始值，便于对照
  // The form's currency/chain may be a Fireblocks assetId (prefilled / from the directory); the request body always carries the generic code + chain;
  // persistAttempt still records the raw values the user submitted, for comparison
  const { currencyCode, cryptoChain } = resolveAsset(rawCurrencyCode, rawCryptoChain);
  const applicantBody = {
    ...buildIdentity(applicant),
    externalUserId: applicant.externalUserId,
    paymentMethod: { type: 'crypto', accountId: applicant.accountId },
  };

  const counterpartyBody = {
    ...buildIdentity(counterparty),
    // 对手方在我方系统内的用户标识（Sumsub 官方 counterparty.externalUserId，个人/公司通用）——
    // 表单选填，从地址簿下拉框回填时自动带上；没填就不带这个 key
    // The counterparty's user id in our system (Sumsub's official counterparty.externalUserId, same
    // field for individual and company) — optional on the form, auto-filled when picking from the
    // directory dropdown; omitted when not filled in
    ...(counterparty.externalUserId ? { externalUserId: counterparty.externalUserId } : {}),
    paymentMethod: {
      type: counterparty.paymentMethodType || 'crypto',
      accountId: counterparty.accountId,
      ...(counterparty.memo ? { memo: counterparty.memo } : {}),
    },
    ...(counterparty.vaspInternalId ? { institutionInfo: { internalId: counterparty.vaspInternalId } } : {}),
  };

  return {
    txnId: txnId || `direct_${Date.now()}`,
    type: 'travelRule',
    // 仅当 applicant 关联的本公司客户配置了 sourceKey 才带，见 submitDirect()
    // Only sent when the company client associated with the applicant has a sourceKey, see submitDirect()
    ...(sourceKey ? { sourceKey } : {}),
    applicant: applicantBody,
    counterparty: counterpartyBody,
    info: {
      direction: direction || 'out',
      amount,
      currencyCode,
      currencyType: 'crypto',
      cryptoParams: {
        cryptoChain: cryptoChain || '',
        ...(contractAddress ? { contractAddress } : {}),
      },
    },
  };
}

async function persistAttempt({ scenario, direction, env, applicant, counterparty, amount, currencyCode, cryptoChain, contractAddress, requestBody, responseBody, success }) {
  if (!dbClient.isConfigured()) {
    console.warn('[Direct Submission] 数据库未配置，跳过历史记录写入');
    return;
  }
  try {
    await dbClient.query(
      `INSERT INTO travel_rule_direct_submissions
         (txn_id, scenario, direction, applicant_type, applicant_external_user_id, applicant_info,
          counterparty_type, counterparty_info, counterparty_vasp_internal_id,
          amount, currency_code, crypto_chain, contract_address, memo, env,
          request_body, response_body, success)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        requestBody.txnId, scenario, direction || 'out',
        applicant.type, applicant.externalUserId || null, JSON.stringify(applicant),
        counterparty.type, JSON.stringify(counterparty), counterparty.vaspInternalId || null,
        amount, currencyCode, cryptoChain || null, contractAddress || null, counterparty.memo || null, env,
        JSON.stringify(requestBody), JSON.stringify(responseBody || null), success,
      ]
    );
  } catch (e) {
    console.warn('[Direct Submission] 历史记录写入失败:', e.message);
  }
}

/**
 * 提交一笔直接 Travel Rule 交易，无论成功或失败都会尝试落库。
 * Submits one direct Travel Rule transaction; attempts to persist it regardless of success or failure.
 */
async function submitDirect(params) {
  const { scenario, direction, env, applicant, counterparty, amount, currencyCode, cryptoChain, contractAddress, applicantId } = params;
  // applicant 是我方一侧的客户（出金=发送方，入金=收款方）：按其 externalUserId 反查本公司客户的
  // sourceKey；调用方显式传了就以调用方为准
  // The applicant is our own side's client (outbound = sender, inbound = receiver): looks up the
  // company client's sourceKey by its externalUserId; an explicit one from the caller wins
  const sourceKey = params.sourceKey || await companyClientPersist.findSourceKeyByExternalUserId(applicant?.externalUserId);
  const requestBody = buildRequestBody({ ...params, sourceKey });

  // 发送方是从"本公司客户"下拉框选的，前端会一并带上该客户已有的 Sumsub applicantId——这种
  // 情况下改走 Sumsub「为已存在申请人提交交易」的姊妹端点（真实 applicantId 直接拼进路径，
  // 不带 levelName 查询参数，因为已存在的 Applicant 早就有 level 了，无需再隐式创建）。
  // 手动输入模式、或选中的客户还没有 sumsub_applicant_id（KYB 还没建完）时，applicantId 为空，
  // 保持原来的 "-" 通配符 + levelName 路径不变。请求体结构两条路径完全一致（buildRequestBody()
  // 不做任何区分），已用 submitTravelRuleAutomated() 的既有实现核实过 Sumsub 这个接口即使
  // applicantId 已知，body 里仍然要求完整的 applicant/counterparty 身份信息。
  //
  // The sender was picked from the "our company clients" dropdown, and the frontend forwards that
  // client's existing Sumsub applicantId along — in that case, switch to Sumsub's sibling "submit
  // transaction for an existing applicant" endpoint (the real applicantId goes straight into the
  // path, no levelName query param, since an existing Applicant already has a level and doesn't
  // need one implicitly assigned). In manual-entry mode, or when the selected client has no
  // sumsub_applicant_id yet (KYB not completed), applicantId is empty and the original "-" wildcard
  // + levelName path is used unchanged. The request body shape is identical either way
  // (buildRequestBody() makes no distinction) — verified against the existing
  // submitTravelRuleAutomated() implementation that Sumsub's endpoint still wants the full
  // applicant/counterparty identity in the body even when applicantId is already known.
  const levelName = params.levelName || await levelSettings.getTrLevelName();
  const path = applicantId
    ? `/resources/applicants/${encodeURIComponent(applicantId)}/kyt/txns/-/data`
    : `/resources/applicants/-/kyt/txns/-/data?levelName=${encodeURIComponent(levelName)}`;

  try {
    const result = await sumsubPost(path, requestBody, env);
    await persistAttempt({ scenario, direction, env, applicant, counterparty, amount, currencyCode, cryptoChain, contractAddress, requestBody, responseBody: result, success: true });
    return { ...result, _requestBody: requestBody };
  } catch (e) {
    await persistAttempt({ scenario, direction, env, applicant, counterparty, amount, currencyCode, cryptoChain, contractAddress, requestBody, responseBody: e?.response?.data || { message: e.message }, success: false });
    // 提交失败还拿不到 kytTxnId，四个 webhook 驱动的通知够不到这里，单独补一封内部通知邮件
    // （见 tr-application-notify-service.js 头部注释），不影响本函数原有的异常传播行为
    // A failed submission never gets a kytTxnId, so the four webhook-driven notifications can't
    // reach this case — send a standalone internal notification email here (see the header comment
    // on tr-application-notify-service.js); doesn't change this function's existing exception
    // propagation
    await trApplicationNotify.notifySubmissionFailed({
      scenario: 'manual_outbound', direction: direction || 'out',
      applicantLabel: applicant.fullName || [applicant.firstName, applicant.lastName].filter(Boolean).join(' ') || applicant.externalUserId,
      applicantWallet: applicant.accountId,
      counterpartyLabel: counterparty.fullName || [counterparty.firstName, counterparty.lastName].filter(Boolean).join(' '),
      counterpartyWallet: counterparty.accountId,
      amount, currencyCode, cryptoChain,
      errorMessage: JSON.stringify(e?.response?.data || e.message),
    });
    throw e;
  }
}

/**
 * 查询历史直接提交记录，供前端"历史记录"下拉框回填表单。
 * Queries past direct-submission records, for the frontend "history" dropdown to auto-fill the form.
 * 数据库未配置或查询失败时返回空数组（前端优雅降级）。
 * Returns an empty array if the database is not configured or the query fails (frontend degrades gracefully).
 */
/** 组装 listSubmissions()/countSubmissions() 共用的 WHERE 条件 */
/** Builds the WHERE conditions shared by listSubmissions()/countSubmissions() */
function buildSubmissionFilter({ scenario, env, direction, applicantExternalUserId, success }) {
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };
  if (scenario)                conditions.push(`scenario = ${push(scenario)}`);
  if (env)                     conditions.push(`env = ${push(env)}`);
  if (direction)                conditions.push(`direction = ${push(direction)}`);
  if (applicantExternalUserId) conditions.push(`applicant_external_user_id ILIKE ${push(`%${applicantExternalUserId}%`)}`);
  if (success !== undefined && success !== '') conditions.push(`success = ${push(success === true || success === 'true')}`);
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

async function listSubmissions({ scenario, env, direction, applicantExternalUserId, success, limit = 50, offset = 0 } = {}) {
  if (!dbClient.isConfigured()) return [];

  const { where, params } = buildSubmissionFilter({ scenario, env, direction, applicantExternalUserId, success });
  const safeLimit  = Math.min(Math.max(parseInt(limit) || 50, 1), 200);
  const safeOffset = Math.max(parseInt(offset) || 0, 0);
  params.push(safeLimit, safeOffset);

  try {
    const result = await dbClient.query(
      `SELECT id, txn_id, scenario, direction, applicant_type, applicant_external_user_id, applicant_info,
              counterparty_type, counterparty_info, counterparty_vasp_internal_id,
              amount, currency_code, crypto_chain, contract_address, memo, env,
              request_body, success, created_at
       FROM travel_rule_direct_submissions ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Direct Submission] 查询历史失败:', e.message);
    return [];
  }
}

/** 统计符合同一组筛选条件的总行数，供前端分页展示「共 N 页」 */
/** Counts rows matching the same filter set, for the frontend's "N pages total" pagination display */
async function countSubmissions({ scenario, env, direction, applicantExternalUserId, success } = {}) {
  if (!dbClient.isConfigured()) return 0;
  const { where, params } = buildSubmissionFilter({ scenario, env, direction, applicantExternalUserId, success });
  try {
    const result = await dbClient.query(`SELECT COUNT(*) FROM travel_rule_direct_submissions ${where}`, params);
    return parseInt(result.rows[0].count, 10);
  } catch (e) {
    console.warn('[Direct Submission] 统计总数失败:', e.message);
    return 0;
  }
}

/**
 * 把调用方自己提交时用的外部 txnId（如 direct_1784414643678）翻译成 Sumsub 自己的内部交易 ID（kytTxnId）。
 * Sumsub 的 GET /resources/kyt/txns/{id} 系列接口只接受它自己签发的内部 ID 作为路径参数，
 * 外部 txnId 只是存放在 data.txnId 里的调用方自定义字段，Sumsub 的查询接口明确拒绝按该字段过滤
 * （GET /resources/kyt/txns/query 会返回 "not allowed in query criteria"），因此这里改为在本地
 * DB 里查找该 txnId 对应的提交记录，取其响应中的 Sumsub id 作为真正的查询参数。
 *
 * Translates the caller's own external txnId (e.g. direct_1784414643678) into Sumsub's internal
 * transaction id (kytTxnId). Sumsub's GET /resources/kyt/txns/{id} endpoints only accept the id
 * Sumsub itself issued as the path parameter — the external txnId is just a caller-supplied field
 * stored under data.txnId, and Sumsub's query endpoint explicitly rejects filtering by it
 * (GET /resources/kyt/txns/query returns "not allowed in query criteria"). So instead we look up
 * the matching submission in the local DB and use the Sumsub id from its stored response.
 *
 * 找不到匹配记录（数据库未配置、非本服务提交、或提交失败无响应 id）时返回 null，调用方应回退到
 * 原始 txnId，让 Sumsub 的错误照常返回。
 * Returns null when no match is found (DB not configured, submitted outside this service, or the
 * submission failed with no response id) — callers should fall back to the original txnId and let
 * Sumsub's own error surface normally.
 */
async function resolveKytTxnId(txnId, env) {
  if (!txnId || !dbClient.isConfigured()) return null;

  const conditions = ['txn_id = $1', 'success = true'];
  const params = [txnId];
  if (env) { params.push(env); conditions.push(`env = $${params.length}`); }

  try {
    const result = await dbClient.query(
      `SELECT response_body->>'id' AS kyt_txn_id
       FROM travel_rule_direct_submissions
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT 1`,
      params
    );
    return result.rows[0]?.kyt_txn_id || null;
  } catch (e) {
    console.warn('[Direct Submission] txnId 解析失败:', e.message);
    return null;
  }
}

module.exports = { submitDirect, listSubmissions, countSubmissions, resolveKytTxnId, buildRequestBody };
