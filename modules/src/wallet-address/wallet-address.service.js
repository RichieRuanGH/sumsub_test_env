'use strict';
/**
 * Sumsub Wallet Address Book(白名单钱包地址簿)服务。纯 Sumsub API 封装,无内部状态。
 * Sumsub Wallet Address Book service. A pure Sumsub API wrapper, no internal state.
 *
 * 前置条件(均为 Sumsub 后台配置,不受本模块代码控制):
 * Preconditions (all Sumsub back-office configuration, not controlled by this module's code):
 *   - 账号需在 Sumsub 系统中注册为 VASP,否则导入接口会拒绝请求
 *   - The account must be registered as a VASP in Sumsub, otherwise the import endpoint rejects requests
 *   - 关联完成后还需在 Dashboard → Travel Rule Settings 中启用自动化校验
 *   - After linking, automated validation must also be enabled in Dashboard → Travel Rule Settings
 */
const crypto = require('crypto');
const { resolveSumsub } = require('../_shared/resolve-sumsub');
const { resolveAsset } = require('../_shared/asset-resolver');

const MAX_IMPORT_BATCH = 10000;

class WalletAddressService {
  /** @param {{sumsub:object}} config */
  constructor(config = {}) {
    this.sumsub = config.sumsub;
  }

  /** SHA-256 Base64 哈希,等价于文档中的 `new Sha256Hash(walletAddress).toBase64()` */
  static hashWalletAddress(walletAddress) {
    return crypto.createHash('sha256').update(walletAddress).digest('base64');
  }

  /**
   * 批量导入钱包地址到白名单地址簿。单次最多 10,000 条(Sumsub 限制)。
   * Bulk-imports wallet addresses into the whitelisted address book. Up to 10,000 entries per call.
   */
  async importWalletAddresses(entries, envName) {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error('entries must be a non-empty array');
    }
    if (entries.length > MAX_IMPORT_BATCH) {
      throw new Error(`单次最多提交 ${MAX_IMPORT_BATCH} 个钱包地址,请分批调用`);
    }
    // asset/chain 可能是 Fireblocks assetId，导入前转成通用币种代码 + 链（未注入转换器时原样）
    // asset/chain may be a Fireblocks assetId; converted to the generic currency code + chain before import (unchanged when no converter is injected)
    const converted = (Array.isArray(entries) ? entries : []).map((e) => {
      if (!e || (!e.asset && !e.chain)) return e;
      const r = resolveAsset(e.asset, e.chain);
      return { ...e, asset: r.currencyCode, chain: r.cryptoChain ?? e.chain };
    });
    const result = await resolveSumsub(this.sumsub, envName).post('/resources/kyt/walletAddress/import', converted);
    console.log(`[WalletAddressModule] 导入 ${entries.length} 条钱包地址完成`);
    return result;
  }

  /**
   * 将钱包地址关联到指定(已存在的)Applicant,实现入站 Travel Rule 数据传输全自动化。
   * Links a wallet address to a specified (existing) Applicant, enabling automated inbound TR data transfer.
   */
  async linkWalletToApplicant(applicantId, paymentData, envName) {
    if (!applicantId) throw new Error('applicantId is required');
    if (!paymentData?.data) throw new Error('paymentData.data is required');

    const body = { ...paymentData, data: { type: 'cryptoWallet', ...paymentData.data } };
    // cryptoWallet 的 currencyCode/cryptoChain 可能是 Fireblocks assetId，转成通用币种代码 + 链
    // For a cryptoWallet, currencyCode/cryptoChain may be a Fireblocks assetId; converted to the generic currency code + chain
    if (body.data.type === 'cryptoWallet' && (body.data.currencyCode || body.data.cryptoChain)) {
      const r = resolveAsset(body.data.currencyCode, body.data.cryptoChain);
      body.data = { ...body.data, currencyCode: r.currencyCode, cryptoChain: r.cryptoChain ?? body.data.cryptoChain };
    }
    const result = await resolveSumsub(this.sumsub, envName).post(
      `/resources/applicants/${encodeURIComponent(applicantId)}/payments`,
      body
    );
    console.log(`[WalletAddressModule] 钱包已关联到 Applicant ${applicantId}`);
    return result;
  }
}

module.exports = { WalletAddressService };
