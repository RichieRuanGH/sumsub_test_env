'use strict';
/**
 * Sumsub Wallet Address Book（白名单钱包地址簿）服务。
 * Sumsub Wallet Address Book (whitelisted wallet address book) service.
 *
 * 独立模块：只依赖 services/sumsub-client.js（复用现有签名 HTTP 客户端），
 * A standalone module: only depends on services/sumsub-client.js (reusing the existing signed HTTP client),
 * 不改动、不依赖任何现有 Travel Rule / KYC / Fireblocks 业务逻辑。
 * and does not modify or depend on any existing Travel Rule / KYC / Fireblocks business logic.
 *
 * 两个能力：
 * Two capabilities:
 *   1. importWalletAddresses — 批量导入钱包地址到白名单地址簿
 *   1. importWalletAddresses — bulk-imports wallet addresses into the whitelisted address book
 *      POST /resources/kyt/walletAddress/import
 *   2. linkWalletToApplicant — 将钱包地址关联到指定（已存在的）Applicant，
 *   2. linkWalletToApplicant — links a wallet address to a specified (existing) Applicant,
 *      实现入站 Travel Rule 数据传输全自动化
 *      enabling fully automated inbound Travel Rule data transfer
 *      POST /resources/applicants/{applicantId}/payments
 *
 * 前置条件（均为 Sumsub 后台配置，不受本模块代码控制）：
 * Preconditions (all are Sumsub back-office configuration, not controlled by this module's code):
 *   - 账号需在 Sumsub 系统中注册为 VASP，否则导入接口会拒绝请求
 *   - The account must be registered as a VASP in the Sumsub system, otherwise the import endpoint will reject requests
 *   - 关联完成后，还需在 Dashboard → Transactions and Travel Rule → Travel Rule
 *   - After linking is complete, you also need to, in Dashboard → Transactions and Travel Rule → Travel Rule
 *     Settings 中将 Automated Wallet Ownership and Applicant Data Confirmation
 *     Settings, set Automated Wallet Ownership and Applicant Data Confirmation
 *     设置为 Automated validation，自动化才会真正生效
 *     to Automated validation for the automation to actually take effect
 */
const crypto = require('crypto');
const { sumsubPost } = require('./sumsub-client');

const MAX_IMPORT_BATCH = 10000;

/**
 * 按 Sumsub 要求生成钱包地址的 SHA-256 Base64 哈希，
 * Generates the SHA-256 Base64 hash of a wallet address as required by Sumsub,
 * 等价于文档中的 `new Sha256Hash(walletAddress).toBase64()`。
 * equivalent to `new Sha256Hash(walletAddress).toBase64()` in the documentation.
 */
function hashWalletAddress(walletAddress) {
  return crypto.createHash('sha256').update(walletAddress).digest('base64');
}

/**
 * 批量导入钱包地址到白名单地址簿。
 * Bulk-imports wallet addresses into the whitelisted address book.
 *
 * entries: [{ walletAddress?, walletAddressHash?, asset, chain }]
 *   - 仅 walletAddress：直接共享地址
 *   - Only walletAddress: shares the address directly
 *   - 仅 walletAddressHash：出于安全原因使用哈希（见 hashWalletAddress()）
 *   - Only walletAddressHash: uses a hash for security reasons (see hashWalletAddress())
 *   - 两者都传：Sumsub 会校验哈希是否与其自行计算的一致
 *   - Both passed: Sumsub will verify that the hash matches what it computes itself
 *
 * 单次最多 10,000 条（Sumsub 限制），超出会在本地直接报错，调用方需自行分批。
 * Up to 10,000 entries per call (Sumsub limit); exceeding this throws locally, and the caller must batch requests itself.
 */
async function importWalletAddresses(entries, envName) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('entries must be a non-empty array');
  }
  if (entries.length > MAX_IMPORT_BATCH) {
    throw new Error(`单次最多提交 ${MAX_IMPORT_BATCH} 个钱包地址，请分批调用`);
  }
  const result = await sumsubPost('/resources/kyt/walletAddress/import', entries, envName);
  console.log(`[WalletAddressBook] 导入 ${entries.length} 条钱包地址完成`);
  return result;
}

/**
 * 将钱包地址关联到指定 Applicant（仅适用于已存在的 Applicant）。
 * Links a wallet address to a specified Applicant (only applicable to an existing Applicant).
 *
 * paymentData: {
 *   externalId,                 // 你方系统内的标识 / your own system's identifier
 *   data: {
 *     type: 'cryptoWallet',     // 未显式提供时默认填充 / defaults to this when not explicitly provided
 *     cryptoChain,
 *     currencyCode,
 *     accountIdentifier?,       // 仅其一 / 或与 accountIdentifierHash 同传做校验 / only one, or pass together with accountIdentifierHash for validation
 *     accountIdentifierHash?,
 *     memo?,
 *   },
 *   institutionInfo?: { issuer: { type: 'license' } },
 * }
 */
async function linkWalletToApplicant(applicantId, paymentData, envName) {
  if (!applicantId) throw new Error('applicantId is required');
  if (!paymentData?.data) throw new Error('paymentData.data is required');

  const body = {
    ...paymentData,
    data: { type: 'cryptoWallet', ...paymentData.data },
  };

  const result = await sumsubPost(
    `/resources/applicants/${encodeURIComponent(applicantId)}/payments`,
    body,
    envName
  );
  console.log(`[WalletAddressBook] 钱包已关联到 Applicant ${applicantId}`);
  return result;
}

module.exports = {
  hashWalletAddress,
  importWalletAddresses,
  linkWalletToApplicant,
};
