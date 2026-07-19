'use strict';
/**
 * Travel Rule 业务逻辑(出金分支1/2 + 入金 After Deposit)。纯 Sumsub API 封装,
 * 不含任何 Express/内存状态依赖,可被任意系统直接调用。
 *
 * Travel Rule business logic (outbound Branch 1/2 + inbound After Deposit). A pure Sumsub API
 * wrapper with no Express/in-memory-state dependency — directly callable by any system.
 */
const { resolveSumsub } = require('../_shared/resolve-sumsub');

class TravelRuleService {
  /**
   * @param {object} config
   * @param {object} config.sumsub - SumsubAuthService 实例,或 forEnvironments() 的 registry
   * @param {string} [config.trLevelName] - Travel Rule WebSDK level,默认 'travel-rule-sdk'
   * @param {number} [config.sdkTtlSecs]  - WebSDK token 默认 TTL(秒),默认 3600
   */
  constructor(config = {}) {
    this.sumsub = config.sumsub;
    this.trLevelName = config.trLevelName || 'travel-rule-sdk';
    this.sdkTtlSecs = config.sdkTtlSecs || 3600;
  }

  /** 格式化交易时间为 Sumsub 要求的 "YYYY-MM-DD HH:mm:ss+0000" 格式(UTC) */
  static formatTxnDate(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} `
      + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}+0000`;
  }

  /**
   * 分支1(全自动):已知发送方 + 受益人身份/VASP 时,直接提交完整 Travel Rule 数据,跳过 SDK。
   * Branch 1 (fully automated): submit the complete Travel Rule data directly, skipping the SDK,
   * when sender + counterparty identity/VASP are known.
   *
   * @param {object} applicant - Sumsub applicant 对象(含 .id, .type, .info)
   * @param {object} txnInfo - { txnId, fromWallet, toWallet, amount, currencyCode, cryptoChain }
   * @param {object} counterpartyProfile - { counterparty_type, counterparty_info, counterparty_vasp_internal_id }
   */
  async submitTravelRuleAutomated(applicant, txnInfo, counterpartyProfile, envName) {
    const body = {
      txnId: txnInfo.txnId,
      type: 'travelRule',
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
        direction: 'out',
        amount: txnInfo.amount,
        currencyCode: txnInfo.currencyCode,
        currencyType: 'crypto',
        cryptoParams: { cryptoChain: txnInfo.cryptoChain || txnInfo.currencyCode },
      },
      txnDate: TravelRuleService.formatTxnDate(),
    };
    const result = await resolveSumsub(this.sumsub, envName).post(
      `/resources/applicants/${encodeURIComponent(applicant.id)}/kyt/txns/-/data`,
      body
    );
    console.log(`[TravelRuleModule] 出金分支1(全自动)提交成功: id=${result?.id || result?.txnId}`);
    return result;
  }

  /**
   * 分支2:生成 TR WebSDK Token,用于用户在前端页面完成 Travel Rule 确认。
   * Branch 2: generates a TR WebSDK Token for the user to complete Travel Rule confirmation on the frontend.
   */
  async initWebSDKToken(externalUserId, txnInfo, envName) {
    const body = {
      userId: externalUserId,
      ttlInSecs: txnInfo.ttlInSecs || this.sdkTtlSecs,
      levelName: txnInfo.levelName || this.trLevelName,
      txnInfo: {
        applicantWalletAddress: txnInfo.fromWallet,
        counterpartyWalletAddress: txnInfo.toWallet,
        amount: txnInfo.amount,
        currencyCode: txnInfo.currencyCode,
        direction: txnInfo.direction,
        txnId: txnInfo.txnId,
        // cryptoChain 为必填项（部分 Sumsub 账号对原生代币也要求非空），回退为 currencyCode 本身
        // cryptoChain is required (some Sumsub accounts demand non-empty even for native tokens); falls back to currencyCode itself
        cryptoChain: txnInfo.cryptoChain || txnInfo.currencyCode,
        ...(txnInfo.vasp ? txnInfo.vasp : {}),
      },
    };
    return resolveSumsub(this.sumsub, envName).post('/resources/tr/sdk/init', body);
  }

  /**
   * 查询是否已有匹配的入金 Travel Rule 记录(避免重复创建)。返回 { found: bool, txnId?, rawTxn? }
   * Checks whether a matching inbound Travel Rule record already exists. Returns { found, txnId?, rawTxn? }
   */
  async findInboundTxn(paymentTxnId, beneficiaryWallet, envName, options = {}) {
    const { counterpartyWallet, amount } = options;
    try {
      const parts = ['data.type=travelRule', 'data.info.direction=in'];
      if (paymentTxnId) {
        parts.push(`data.info.paymentTxnId=${encodeURIComponent(paymentTxnId)}`);
      } else {
        if (!beneficiaryWallet || !counterpartyWallet || amount == null) {
          console.warn('[TravelRuleModule] 入金查重:无 paymentTxnId 且钱包/金额信息不全,跳过查重(视为未找到)');
          return { found: false };
        }
        parts.push(`data.applicant.paymentMethod.accountId=${encodeURIComponent(beneficiaryWallet)}`);
        parts.push(`data.counterparty.paymentMethod.accountId=${encodeURIComponent(counterpartyWallet)}`);
        parts.push(`data.info.amount__gte=${amount - 1}`);
        parts.push(`data.info.amount__lte=${amount + 1}`);
      }

      const data = await resolveSumsub(this.sumsub, envName).get(
        `/resources/kyt/txns/query/-;${parts.join(';')}?order=-createdAt&limit=1`
      );
      const txns = data?.list?.items || data?.list || data?.items || data?.data || (Array.isArray(data) ? data : []);
      if (txns.length > 0) {
        const txn = txns[0];
        console.log(`[TravelRuleModule] 入金:找到已有 TR case: txnId=${txn.id}`);
        return { found: true, txnId: txn.id, rawTxn: txn };
      }
      return { found: false };
    } catch (e) {
      const status = e?.response?.status;
      if (status !== 404) console.warn(`[TravelRuleModule] findInboundTxn 查询失败 (HTTP ${status || 'N/A'}):`, e.message);
      return { found: false };
    }
  }

  /**
   * 创建入金方向的 Travel Rule 交易("After Deposit" 直接 API 方式)。
   * Creates an inbound-direction Travel Rule transaction (the "After Deposit" direct API approach).
   */
  async createInboundTravelRule(txnInfo, envName) {
    const applicant = {
      externalUserId: txnInfo.userId,
      paymentMethod: { type: 'crypto', accountId: txnInfo.toWallet },
    };
    if (txnInfo.userName) applicant.fullName = txnInfo.userName;

    const body = {
      type: 'travelRule',
      info: {
        direction: 'in',
        paymentTxnId: txnInfo.txnId,
        amount: txnInfo.amount,
        currencyCode: txnInfo.currencyCode,
        ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
      },
      applicant,
      counterparty: {
        paymentMethod: { type: 'crypto', accountId: txnInfo.fromWallet },
      },
    };

    const result = await resolveSumsub(this.sumsub, envName).post('/resources/kyt/txns', body);
    console.log(`[TravelRuleModule] 入金 TR 创建成功: id=${result.id || result.txnId}, status=${result.status}`);
    return result;
  }

  /**
   * 入金 WebSDK Token("After Deposit" WebSDK 降级方案)。
   * Inbound WebSDK Token (the "After Deposit" WebSDK fallback approach).
   */
  async initInboundWebSDK(txnInfo, envName) {
    const body = {
      userId: txnInfo.userId,
      ttlInSecs: txnInfo.ttlInSecs || this.sdkTtlSecs,
      levelName: txnInfo.levelName || this.trLevelName,
      txnInfo: {
        direction: 'in',
        paymentTxnId: txnInfo.txnId,
        applicantWalletAddress: txnInfo.toWallet,
        counterpartyWalletAddress: txnInfo.fromWallet,
        amount: txnInfo.amount,
        currencyCode: txnInfo.currencyCode,
        cryptoChain: txnInfo.cryptoChain || txnInfo.currencyCode,
      },
    };
    const result = await resolveSumsub(this.sumsub, envName).post('/resources/tr/sdk/init', body);
    console.log('[TravelRuleModule] 入金 WebSDK token 生成成功 (After Deposit 降级方案)');
    return result;
  }

  /**
   * 出金交易链上确认完成后,将区块链交易哈希回传更新到对应的 Sumsub Travel Rule 记录。
   * After an outbound transaction is confirmed on-chain, writes the blockchain tx hash back to Sumsub.
   * @param {string} kytTxnId - Sumsub 分配的 KYT/TR 记录 ID(不是 Fireblocks 交易 ID)
   * @param {string} txnHash  - 链上交易哈希
   */
  async updateTravelRuleHash(kytTxnId, txnHash, envName) {
    const result = await resolveSumsub(this.sumsub, envName).patch(
      `/resources/kyt/txns/${encodeURIComponent(kytTxnId)}/data`,
      { txnHash }
    );
    console.log(`[TravelRuleModule] 已回传链上交易哈希 (kytTxnId=${kytTxnId}, txnHash=${txnHash})`);
    return result;
  }
}

module.exports = { TravelRuleService };
