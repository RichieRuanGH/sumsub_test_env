'use strict';
/**
 * Travel Rule 业务逻辑（出金分支1/2 + 入金 After Deposit）。
 * 纯业务函数，不含 Express 依赖，可被路由层或未来其他调用方（CLI、其他系统）直接复用。
 */
const config = require('../config');
const { sumsubGet, sumsubPost } = require('./sumsub-client');

const { trLevelName, sdkTtlSecs } = config.sumsub;

/**
 * 根据钱包地址查找已有 TR case（出金分支1）。
 * 返回 { found: bool, txnId?, applicantId?, rawTxn? }
 */
async function findExistingCase(walletAddress, envName) {
  try {
    const data = await sumsubGet(
      `/resources/kyt/txns/list?applicantWalletAddress=${encodeURIComponent(walletAddress)}&limit=5`,
      envName
    );
    const txns = data?.list || data?.items || data?.data || [];
    if (txns.length > 0) {
      const txn = txns[0];
      console.log(`[TR] 找到已有 case: txnId=${txn.id}, applicantId=${txn.applicantId}`);
      return { found: true, txnId: txn.id, applicantId: txn.applicantId, rawTxn: txn };
    }
    return { found: false };
  } catch (e) {
    const status = e?.response?.status;
    console.warn(`[TR] findExistingCase 查询失败 (HTTP ${status || 'N/A'}):`, e.message);
    return { found: false };
  }
}

/**
 * 分支1：直接通过 API 提交 Travel Rule（applicant 已有验证数据）。
 * 调用 POST /resources/kyt/txns 以 applicantId + 交易信息直接创建 KYT/TR 记录。
 *
 * txnInfo 字段：fromWallet, toWallet, amount, currencyCode, cryptoChain, direction, txnId
 * txnInfo.vasp（可选，机构间传输）：
 *   { originatorVasp: { vaspName, vaspLei, vaspBic, vaspCountry },
 *     beneficiaryVasp: { vaspName, vaspLei, vaspBic, vaspCountry } }
 */
async function submitTravelRuleDirect(applicantId, txnInfo, envName) {
  const body = {
    applicantId,
    info: {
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
  return sumsubPost('/resources/kyt/txns', body, envName);
}

/**
 * 分支2：生成 TR WebSDK Token，用于用户在前端页面完成 Travel Rule 确认。
 *
 * txnInfo 字段：fromWallet, toWallet, amount, currencyCode, cryptoChain, direction, txnId
 * txnInfo.vasp（可选，机构间传输）：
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
 *
 * 查询策略（参照 Sumsub「Find specific TR transactions」文档）：
 *   1. paymentTxnId 可用 —— 视为最可靠的唯一标识，仅凭它即可确认是否已存在，
 *      不再叠加钱包/金额条件（避免过度限制导致本该匹配的记录被漏查）。
 *   2. paymentTxnId 不可用 —— 必须同时具备发送方钱包（counterpartyWallet）、
 *      受益人钱包（beneficiaryWallet）和交易金额，三者缺一则查重条件不足，
 *      直接判定为「未找到」（宁可后续重复创建，也不能误判为已存在）。
 *      金额使用范围查询 data.info.amount__gte / __lte，容差 ±1，不做精确匹配。
 *
 * 返回 { found: bool, txnId?, rawTxn? }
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
 * 作为受益人 VASP，在收到链上入金但缺少 TR 数据交换时主动发起事后核查。
 * 需要在 Sumsub Dashboard → Rules Library 中安装并激活 Travel Rule 规则包。
 *
 * txnInfo 字段：
 *   txnId        — 用作 paymentTxnId（Fireblocks TX ID 或链上 Hash）
 *   toWallet     — 受益人（我方）钱包地址
 *   fromWallet   — 发送方（外部）钱包地址
 *   userId       — 受益人在我系统中的 externalUserId
 *   userName     — 受益人姓名（可选）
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
 * 当 POST /resources/kyt/txns 不可用时（Dashboard 未配置规则包），
 * 改为生成 WebSDK Token 供受益人通过链接完成入金 TR 确认。
 * Sumsub 后续会基于 paymentTxnId 联系发送方 VASP。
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

module.exports = {
  findExistingCase,
  submitTravelRuleDirect,
  initWebSDKToken,
  findInboundTxn,
  createInboundTravelRule,
  initInboundWebSDK,
};
