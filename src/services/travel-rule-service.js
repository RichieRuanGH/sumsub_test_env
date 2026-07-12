'use strict';
/**
 * Travel Rule 业务逻辑（出金分支1/2 + 入金 After Deposit）。
 * Travel Rule business logic (outbound Branch 1/2 + inbound After Deposit).
 * 纯业务函数，不含 Express 依赖，可被路由层或未来其他调用方（CLI、其他系统）直接复用。
 * Pure business functions with no Express dependency, directly reusable by the routing layer or future callers (CLI, other systems).
 */
const config = require('../config');
const { sumsubGet, sumsubPost, sumsubPatch } = require('./sumsub-client');

const { trLevelName, sdkTtlSecs } = config.sumsub;

/**
 * 格式化交易时间为 Sumsub 要求的 "YYYY-MM-DD HH:mm:ss+0000" 格式（UTC）。
 * Formats the transaction time into the "YYYY-MM-DD HH:mm:ss+0000" (UTC) format required by Sumsub.
 */
function formatTxnDate(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} `
       + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}+0000`;
}

/**
 * 分支1（全自动）：已知发送方 + 受益人身份/VASP 时，直接提交完整 Travel Rule
 * Branch 1 (fully automated): when sender + counterparty identity/VASP are known, submit the complete Travel Rule
 * 数据，跳过 SDK。POST /resources/applicants/{applicantId}/kyt/txns/-/data，
 * data directly, skipping the SDK. POST /resources/applicants/{applicantId}/kyt/txns/-/data,
 * Content-Type: application/x-ndjson。
 *
 * @param {object} applicant - Sumsub applicant 对象（含 .id, .type, .info），
 * @param {object} applicant - Sumsub applicant object (includes .id, .type, .info),
 *   直接来自 applicantService.getOrCreateApplicant()/getApplicant() 的返回值
 *   directly the return value of applicantService.getOrCreateApplicant()/getApplicant()
 * @param {object} txnInfo - { txnId, fromWallet, toWallet, amount, currencyCode, cryptoChain }
 * @param {object} counterpartyProfile - counterparty-profile-service.js 查到的已存档案
 * @param {object} counterpartyProfile - Saved profile looked up from counterparty-profile-service.js
 *   { counterparty_type, counterparty_info, counterparty_vasp_internal_id }
 */
async function submitTravelRuleAutomated(applicant, txnInfo, counterpartyProfile, envName) {
  const body = {
    txnId: txnInfo.txnId,
    type : 'travelRule',
    applicant: {
      type: applicant.type,
      ...(applicant.type === 'company'
        ? { companyName: applicant.info?.companyName }
        : { firstName: applicant.info?.firstName, lastName: applicant.info?.lastName }),
      paymentMethod: { type: 'crypto', accountId: txnInfo.fromWallet },
    },
    counterparty: {
      type: counterpartyProfile.counterparty_type,
      ...(counterpartyProfile.counterparty_type === 'company'
        ? { companyName: counterpartyProfile.counterparty_info?.companyName }
        : { firstName: counterpartyProfile.counterparty_info?.firstName, lastName: counterpartyProfile.counterparty_info?.lastName }),
      paymentMethod: { type: 'crypto', accountId: txnInfo.toWallet },
      ...(counterpartyProfile.counterparty_vasp_internal_id
        ? { institutionInfo: { internalId: counterpartyProfile.counterparty_vasp_internal_id } }
        : {}),
    },
    info: {
      direction   : 'out',
      amount      : txnInfo.amount,
      currencyCode: txnInfo.currencyCode,
      currencyType: 'crypto',
      cryptoParams: { cryptoChain: txnInfo.cryptoChain || txnInfo.currencyCode },
    },
    txnDate: formatTxnDate(),
  };
  // 注：文档标注该端点用 application/x-ndjson，但实测该 Content-Type 对单条记录
  // Note: docs indicate this endpoint uses application/x-ndjson, but testing shows this Content-Type
  // 返回 415（该值大概率是给"一次提交多条"的批量场景用的）；单条提交时
  // returns 415 for a single record (this value is likely intended for "submit multiple at once" batch scenarios); for single submissions
  // application/json（sumsubPost 默认值）才是账号实际接受的格式，已验证成功。
  // application/json (sumsubPost's default) is the format actually accepted by the account, verified to work.
  const result = await sumsubPost(
    `/resources/applicants/${encodeURIComponent(applicant.id)}/kyt/txns/-/data`,
    body, envName
  );
  console.log(`[TR] 出金分支1（全自动）提交成功: id=${result?.id || result?.txnId}`);
  return result;
}

/**
 * 分支2：生成 TR WebSDK Token，用于用户在前端页面完成 Travel Rule 确认。
 * Branch 2: generates a TR WebSDK Token, used by the user to complete Travel Rule confirmation on the frontend page.
 *
 * txnInfo 字段：fromWallet, toWallet, amount, currencyCode, cryptoChain, direction, txnId
 * txnInfo fields: fromWallet, toWallet, amount, currencyCode, cryptoChain, direction, txnId
 * txnInfo.vasp（可选，机构间传输）：
 * txnInfo.vasp (optional, for inter-institution transfers):
 *   { originatorVasp: { vaspName, vaspLei, vaspBic, vaspCountry },
 *     beneficiaryVasp: { vaspName, vaspLei, vaspBic, vaspCountry } }
 */
async function initWebSDKToken(externalUserId, txnInfo, envName) {
  const body = {
    userId    : externalUserId,
    ttlInSecs : txnInfo.ttlInSecs || sdkTtlSecs,
    levelName : txnInfo.levelName || trLevelName,
    txnInfo   : {
      applicantWalletAddress    : txnInfo.fromWallet,
      counterpartyWalletAddress : txnInfo.toWallet,
      amount                    : txnInfo.amount,
      currencyCode              : txnInfo.currencyCode,
      direction                 : txnInfo.direction,
      txnId                     : txnInfo.txnId,
      ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
      ...(txnInfo.vasp        ? txnInfo.vasp                         : {}),
    },
  };
  return sumsubPost('/resources/tr/sdk/init', body, envName);
}

/**
 * 查询是否已有匹配的入金 Travel Rule 记录（避免重复创建）。
 * Checks whether a matching inbound Travel Rule record already exists (to avoid duplicate creation).
 *
 * 查询策略（参照 Sumsub「Find specific TR transactions」文档）：
 * Query strategy (following Sumsub's "Find specific TR transactions" documentation):
 *   1. paymentTxnId 可用 —— 视为最可靠的唯一标识，仅凭它即可确认是否已存在，
 *   1. paymentTxnId available — treated as the most reliable unique identifier; it alone is enough to confirm existence,
 *      不再叠加钱包/金额条件（避免过度限制导致本该匹配的记录被漏查）。
 *      no additional wallet/amount conditions are layered on (to avoid over-restricting and missing records that should match).
 *   2. paymentTxnId 不可用 —— 必须同时具备发送方钱包（counterpartyWallet）、
 *   2. paymentTxnId unavailable — sender wallet (counterpartyWallet),
 *      受益人钱包（beneficiaryWallet）和交易金额，三者缺一则查重条件不足，
 *      beneficiary wallet (beneficiaryWallet), and transaction amount must all be present; if any is missing, the dedup condition is insufficient,
 *      直接判定为「未找到」（宁可后续重复创建，也不能误判为已存在）。
 *      and it is directly judged as "not found" (better to risk a duplicate creation later than to mistakenly assume it already exists).
 *      金额使用范围查询 data.info.amount__gte / __lte，容差 ±1，不做精确匹配。
 *      Amount uses a range query data.info.amount__gte / __lte, tolerance ±1, not an exact match.
 *
 * 返回 { found: bool, txnId?, rawTxn? }
 * Returns { found: bool, txnId?, rawTxn? }
 */
async function findInboundTxn(paymentTxnId, beneficiaryWallet, envName, options = {}) {
  const { counterpartyWallet, amount } = options;
  try {
    const parts = ['data.type=travelRule', 'data.info.direction=in'];

    if (paymentTxnId) {
      parts.push(`data.info.paymentTxnId=${encodeURIComponent(paymentTxnId)}`);
    } else {
      if (!beneficiaryWallet || !counterpartyWallet || amount == null) {
        console.warn('[TR] 入金查重：无 paymentTxnId 且钱包/金额信息不全，跳过查重（视为未找到）');
        return { found: false };
      }
      parts.push(`data.applicant.paymentMethod.accountId=${encodeURIComponent(beneficiaryWallet)}`);
      parts.push(`data.counterparty.paymentMethod.accountId=${encodeURIComponent(counterpartyWallet)}`);
      parts.push(`data.info.amount__gte=${amount - 1}`);
      parts.push(`data.info.amount__lte=${amount + 1}`);
    }

    const data = await sumsubGet(`/resources/kyt/txns/query/-;${parts.join(';')}?order=-createdAt&limit=1`, envName);
    // query 端点返回 { list: { items: [...], totalItems: N } }
    // The query endpoint returns { list: { items: [...], totalItems: N } }
    const txns = data?.list?.items || data?.list || data?.items || data?.data || (Array.isArray(data) ? data : []);
    if (txns.length > 0) {
      const txn = txns[0];
      console.log(`[TR] 入金：找到已有 TR case: txnId=${txn.id}`);
      return { found: true, txnId: txn.id, rawTxn: txn };
    }
    return { found: false };
  } catch (e) {
    const status = e?.response?.status;
    if (status !== 404) console.warn(`[TR] findInboundTxn 查询失败 (HTTP ${status || 'N/A'}):`, e.message);
    return { found: false };
  }
}

/**
 * 创建入金方向的 Travel Rule 交易（"After Deposit" 直接 API 方式）。
 * Creates an inbound-direction Travel Rule transaction (the "After Deposit" direct API approach).
 * 作为受益人 VASP，在收到链上入金但缺少 TR 数据交换时主动发起事后核查。
 * As the beneficiary VASP, proactively initiates a post-hoc check when an on-chain deposit is received but TR data exchange is missing.
 * 需要在 Sumsub Dashboard → Rules Library 中安装并激活 Travel Rule 规则包。
 * Requires the Travel Rule rule pack to be installed and activated in Sumsub Dashboard → Rules Library.
 *
 * txnInfo 字段：
 * txnInfo fields:
 *   txnId        — 用作 paymentTxnId（Fireblocks TX ID 或链上 Hash）
 *   txnId        — used as paymentTxnId (Fireblocks TX ID or on-chain hash)
 *   toWallet     — 受益人（我方）钱包地址
 *   toWallet     — beneficiary (our side) wallet address
 *   fromWallet   — 发送方（外部）钱包地址
 *   fromWallet   — sender (external) wallet address
 *   userId       — 受益人在我系统中的 externalUserId
 *   userId       — beneficiary's externalUserId in our system
 *   userName     — 受益人姓名（可选）
 *   userName     — beneficiary name (optional)
 *   amount, currencyCode, cryptoChain
 */
async function createInboundTravelRule(txnInfo, envName) {
  const applicant = {
    externalUserId: txnInfo.userId,
    paymentMethod : { type: 'crypto', accountId: txnInfo.toWallet },
  };
  if (txnInfo.userName) applicant.fullName = txnInfo.userName;

  const body = {
    type       : 'travelRule',
    info       : {
      direction    : 'in',
      paymentTxnId : txnInfo.txnId,
      amount       : txnInfo.amount,
      currencyCode : txnInfo.currencyCode,
      ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
    },
    applicant,
    counterparty: {
      paymentMethod: { type: 'crypto', accountId: txnInfo.fromWallet },
    },
  };

  const result = await sumsubPost('/resources/kyt/txns', body, envName);
  console.log(`[TR] 入金 TR 创建成功: id=${result.id || result.txnId}, status=${result.status}`);
  return result;
}

/**
 * 入金 WebSDK Token（"After Deposit" WebSDK 降级方案）。
 * Inbound WebSDK Token (the "After Deposit" WebSDK fallback approach).
 * 当 POST /resources/kyt/txns 不可用时（Dashboard 未配置规则包），
 * When POST /resources/kyt/txns is unavailable (rule pack not configured in Dashboard),
 * 改为生成 WebSDK Token 供受益人通过链接完成入金 TR 确认。
 * generate a WebSDK Token instead, for the beneficiary to complete inbound TR confirmation via a link.
 * Sumsub 后续会基于 paymentTxnId 联系发送方 VASP。
 * Sumsub will subsequently contact the sender VASP based on paymentTxnId.
 */
async function initInboundWebSDK(txnInfo, envName) {
  const body = {
    userId   : txnInfo.userId,
    ttlInSecs: txnInfo.ttlInSecs || sdkTtlSecs,
    levelName: txnInfo.levelName || trLevelName,
    txnInfo  : {
      direction                : 'in',
      paymentTxnId             : txnInfo.txnId,
      applicantWalletAddress   : txnInfo.toWallet,
      counterpartyWalletAddress: txnInfo.fromWallet,
      amount                   : txnInfo.amount,
      currencyCode             : txnInfo.currencyCode,
      ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
    },
  };
  const result = await sumsubPost('/resources/tr/sdk/init', body, envName);
  console.log(`[TR] 入金 WebSDK token 生成成功 (After Deposit 降级方案)`);
  return result;
}

/**
 * 出金交易链上确认完成后，将区块链交易哈希回传更新到对应的 Sumsub Travel Rule 记录。
 * After an outbound transaction is confirmed on-chain, writes back the blockchain transaction hash to the corresponding Sumsub Travel Rule record.
 * PATCH /resources/kyt/txns/{kytTxnId}/data
 *
 * @param {string} kytTxnId - Sumsub 分配的 KYT/TR 记录 ID（不是 Fireblocks 交易 ID）
 * @param {string} kytTxnId - The KYT/TR record ID assigned by Sumsub (not the Fireblocks transaction ID)
 * @param {string} txnHash  - 链上交易哈希
 * @param {string} txnHash  - On-chain transaction hash
 */
async function updateTravelRuleHash(kytTxnId, txnHash, envName) {
  const result = await sumsubPatch(`/resources/kyt/txns/${encodeURIComponent(kytTxnId)}/data`, { txnHash }, envName);
  console.log(`[TR] 已回传链上交易哈希 (kytTxnId=${kytTxnId}, txnHash=${txnHash})`);
  return result;
}

module.exports = {
  submitTravelRuleAutomated,
  formatTxnDate,
  initWebSDKToken,
  findInboundTxn,
  createInboundTravelRule,
  initInboundWebSDK,
  updateTravelRuleHash,
};
