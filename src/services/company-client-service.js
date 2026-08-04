'use strict';
/**
 * 本公司客户管理业务逻辑（出金 Travel Rule 自动化场景1，步骤1-3）。
 * Company client management business logic (outbound Travel Rule automation scenario 1, steps 1-3).
 *
 * 步骤1/2：手动录入 KYB 详情 → 调 Sumsub 创建 applicant（企业类型）→ 记录回传的 applicantId。
 * 步骤3：手动"添加 payment"——支持 Sumsub Add Payment Method 全部 5 种类型
 *        （cryptoWallet/bankCard/bankAccount/eWallet/other，见 buildSumsubPaymentData()），
 *        同时调用 Sumsub POST /resources/applicants/{id}/payments 把该支付方式关联到客户的 applicant。
 *
 * Step 1/2: manually enter KYB details → call Sumsub to create a (company-type) applicant → record
 * the returned applicantId.
 * Step 3: manually "add payment" — supports all 5 Sumsub Add Payment Method types
 * (cryptoWallet/bankCard/bankAccount/eWallet/other, see buildSumsubPaymentData()), and also calls
 * Sumsub POST /resources/applicants/{id}/payments to link that payment method to the client's applicant.
 */
const applicantService     = require('./applicant-service');
const walletService         = require('./wallet-address-service');
const companyClientPersist  = require('./company-client-persistence-service');

/**
 * 校验各支付方式类型的必填字段（依 https://docs.sumsub.com/reference/add-payment-method 的
 * 请求示例推断；accountIdentifier 统一由 address 参数承载）。
 * Validates the required fields per payment method type (inferred from the request examples at
 * https://docs.sumsub.com/reference/add-payment-method; accountIdentifier is uniformly carried by
 * the address parameter).
 */
function validatePaymentFields(paymentType, { vaultAccountId, address, currencyCode, cryptoChain, fullName, validUntil, subType }) {
  switch (paymentType) {
    case 'cryptoWallet':
      // cryptoWallet 允许只登记 vaultAccountId、暂不提供地址（自动化匹配专用绑定，不调用 Sumsub）；
      // 一旦提供 address 则必须同时提供 cryptoChain/currencyCode，才能正常关联 Sumsub payment
      // cryptoWallet allows registering only a vaultAccountId with no address yet (an
      // automation-matching-only binding, doesn't call Sumsub); once an address is provided,
      // cryptoChain/currencyCode must also be provided for the Sumsub payment link to succeed
      if (!vaultAccountId && !address) throw new Error('vaultAccountId or address is required for cryptoWallet');
      if (address && (!cryptoChain || !currencyCode)) throw new Error('cryptoChain and currencyCode are required when providing an address for cryptoWallet');
      break;
    case 'bankCard':
      if (!address)    throw new Error('accountIdentifier (address) is required for bankCard');
      if (!fullName)   throw new Error('fullName is required for bankCard');
      if (!validUntil) throw new Error('validUntil is required for bankCard');
      break;
    case 'bankAccount':
      if (!address)  throw new Error('accountIdentifier (address) is required for bankAccount');
      if (!fullName) throw new Error('fullName is required for bankAccount');
      break;
    case 'eWallet':
      if (!address) throw new Error('accountIdentifier (address) is required for eWallet');
      if (!subType) throw new Error('subType is required for eWallet');
      break;
    case 'other':
      // 官方文档示例未列出 subType，但实测 Sumsub 沙盒账号明确要求 eWallet/other 都必须提供
      // subType（返回 "subType must not be empty for types: [eWallet, other]"）——以实测行为为准
      // The official doc example doesn't list subType, but a live sandbox test confirmed Sumsub
      // requires it for both eWallet/other ("subType must not be empty for types: [eWallet,
      // other]") — trusting the observed live behavior over the doc excerpt
      if (!address) throw new Error('accountIdentifier (address) is required for other');
      if (!subType) throw new Error('subType is required for other');
      break;
    default:
      throw new Error(`unsupported paymentType: ${paymentType}`);
  }
}

/** 按类型拼装 Sumsub POST /resources/applicants/{id}/payments 的 data 对象 */
/** Assembles the data object for Sumsub POST /resources/applicants/{id}/payments, per type */
function buildSumsubPaymentData(paymentType, { address, currencyCode, cryptoChain, fullName, validUntil, subType }) {
  switch (paymentType) {
    case 'bankCard':    return { type: 'bankCard', fullName, accountIdentifier: address, validUntil };
    case 'bankAccount': return { type: 'bankAccount', fullName, accountIdentifier: address };
    case 'eWallet':      return { type: 'eWallet', subType, accountIdentifier: address };
    case 'other':        return { type: 'other', subType, accountIdentifier: address };
    case 'cryptoWallet':
    default:
      return { type: 'cryptoWallet', cryptoChain, currencyCode, accountIdentifier: address };
  }
}

/** 按用户约定的 KYB 字段结构拼装 Sumsub info 对象（type/nameType/fullName/fullNameEn/address/ceo/residenceCountry） */
/** Assembles the Sumsub info object per the agreed KYB field structure (type/nameType/fullName/fullNameEn/address/ceo/residenceCountry) */
function buildCompanyInfo(input) {
  const { nameType, fullName, fullNameEn, addressCountry, ceo, residenceCountry } = input;
  if (!fullName)        throw new Error('fullName is required');
  if (!addressCountry)  throw new Error('address.country (addressCountry) is required');
  if (!ceo?.firstName || !ceo?.lastName) throw new Error('ceo.firstName/lastName is required');
  if (!residenceCountry) throw new Error('residenceCountry is required');

  return {
    nameType: nameType || 'legalName',
    fullName,
    fullNameEn: fullNameEn || fullName,
    address: { country: addressCountry },
    ceo: {
      firstName: ceo.firstName,
      firstNameEn: ceo.firstNameEn || ceo.firstName,
      lastName: ceo.lastName,
      lastNameEn: ceo.lastNameEn || ceo.lastName,
      nameType: ceo.nameType || 'birthName',
      ...(ceo.dob ? { dob: ceo.dob } : {}),
    },
    residenceCountry,
  };
}

/**
 * 创建一个本公司客户：先调 Sumsub 创建/复用 applicant（按 externalUserId 去重，
 * 见 applicant-service.js.getOrCreateApplicant），成功后再落库——避免出现"本地已建、
 * Sumsub 未建"的孤儿记录；Sumsub 端已是幂等操作，DB 写入失败可直接重试整个调用。
 *
 * Creates a company client: first calls Sumsub to create/reuse the applicant (deduped by
 * externalUserId, see applicant-service.js.getOrCreateApplicant), only persisting locally after
 * that succeeds — avoiding an orphan "created locally but not in Sumsub" record. The Sumsub side is
 * already idempotent, so a DB write failure can simply be retried by calling this again.
 */
async function createClient(input) {
  const { externalUserId, fireblocksWorkspaceId, notifyEmail, env, levelName } = input;
  if (!externalUserId)        throw new Error('externalUserId is required');
  if (!fireblocksWorkspaceId) throw new Error('fireblocksWorkspaceId is required');

  const companyInfo = buildCompanyInfo(input);

  const { applicant } = await applicantService.getOrCreateApplicant(externalUserId, {
    type: 'company', info: companyInfo, levelName, env,
  });

  const clientRow = await companyClientPersist.createClient({
    externalUserId, fireblocksWorkspaceId, companyInfo, levelName, notifyEmail, env,
  });
  const updated = await companyClientPersist.markApplicantCreated(clientRow.id, applicant.id);
  return updated || clientRow;
}

async function listClients(filters) {
  return companyClientPersist.listClients(filters);
}

async function getClient(clientId) {
  return companyClientPersist.getClient(clientId);
}

async function updateClient(clientId, patch) {
  return companyClientPersist.updateClient(clientId, patch);
}

/**
 * 步骤3：手动"添加 payment"——绑定支付方式到客户（支持全部 5 种 Sumsub 类型），
 * 若提供了 accountIdentifier（address）同时关联到 Sumsub applicant。
 * Step 3: manually "add payment" — binds a payment method to the client (all 5 Sumsub types
 * supported); if an accountIdentifier (address) is provided, also links it to the Sumsub applicant.
 */
async function addVaultBinding(clientId, params) {
  const {
    vaultAccountId, address, assetId, currencyCode, cryptoChain,
    fullName, validUntil, subType, externalId, env,
  } = params;
  const paymentType = params.paymentType || 'cryptoWallet';

  const client = await companyClientPersist.getClient(clientId);
  if (!client) throw new Error(`company client not found: ${clientId}`);
  validatePaymentFields(paymentType, { vaultAccountId, address, currencyCode, cryptoChain, fullName, validUntil, subType });

  const binding = await companyClientPersist.addVaultBinding(clientId, {
    vaultAccountId, address, assetId: assetId || cryptoChain, paymentType, currencyCode, cryptoChain, fullName, validUntil, subType,
  });

  let sumsubPayment = null;
  if (address && client.sumsub_applicant_id) {
    try {
      sumsubPayment = await walletService.linkWalletToApplicant(
        client.sumsub_applicant_id,
        {
          externalId: externalId || `${paymentType}_${vaultAccountId || address}_${Date.now()}`,
          data: buildSumsubPaymentData(paymentType, { address, currencyCode, cryptoChain, fullName, validUntil, subType }),
        },
        env || client.env
      );
    } catch (e) {
      console.warn(`[Company Client] Sumsub payments 关联失败 (clientId=${clientId}):`, e?.response?.data || e.message);
    }
  }
  return { binding, sumsubPayment };
}

async function listVaultBindings(clientId) {
  return companyClientPersist.listVaultBindings(clientId);
}

/**
 * 删除一条 Vault/Payment 绑定：目前只删本地登记表。
 * Sumsub 官方 API 文档只公开了 Add Payment Method（POST /resources/applicants/{id}/payments），
 * 没有查到对应的删除/移除端点（也没有把创建时返回的 Sumsub payment id 落库），所以这里不会、也
 * 暂时无法联动删除 Sumsub 侧的记录——如果误绑定时已经调用成功了 Sumsub payments 关联，需要人工
 * 到 Sumsub 后台核实/清理。
 * Deletes a Vault/Payment binding: currently local-registry-only.
 * Sumsub's public API docs only document Add Payment Method
 * (POST /resources/applicants/{id}/payments); no corresponding delete/remove endpoint was found
 * (and the Sumsub payment id returned at creation time isn't persisted either), so this cannot also
 * remove the Sumsub-side record for now — if a mis-bound entry was already successfully linked to
 * Sumsub, it needs to be manually reviewed/cleaned up in the Sumsub dashboard.
 */
async function deleteVaultBinding(clientId, vaultBindingId) {
  return companyClientPersist.deleteVaultBinding(clientId, vaultBindingId);
}

/** Sumsub Webhook: applicantReviewed —— 命中本场景登记的客户才更新 kyb_status，未命中忽略 */
/** Sumsub webhook: applicantReviewed — only updates kyb_status when it matches a client registered in this scenario, ignored otherwise */
async function handleApplicantReviewedWebhook(payload) {
  const applicantId = payload.applicantId;
  if (!applicantId) return;
  const reviewAnswer = payload.reviewResult?.reviewAnswer;
  const kybStatus = reviewAnswer === 'GREEN' ? 'approved' : 'rejected';
  const updated = await companyClientPersist.updateKybStatus(applicantId, kybStatus);
  if (updated) {
    console.log(`[Company Client] KYB 状态已更新 (applicantId=${applicantId}, kybStatus=${kybStatus})`);
  }
}

/**
 * 手动刷新 KYB 状态：直接查 Sumsub 当前 applicant 详情，而不是等 applicantReviewed webhook。
 * 用于 webhook 因故没收到/处理失败时手动补齐本地状态（管理面板"刷新 KYB"按钮）。
 * reviewStatus 还不是 completed（审核尚未出最终结果）时原样返回，不改动本地状态。
 *
 * Manually refreshes KYB status: queries Sumsub for the applicant's current detail directly,
 * instead of waiting for the applicantReviewed webhook. Used to manually backfill the local status
 * when the webhook was missed/failed to process (the admin panel's "Refresh KYB" button). When
 * reviewStatus isn't yet completed (no final result), returns as-is without changing local state.
 */
async function refreshKybStatus(clientId, env) {
  const client = await companyClientPersist.getClient(clientId);
  if (!client) throw new Error(`company client not found: ${clientId}`);
  if (!client.sumsub_applicant_id) throw new Error('client has no sumsub_applicant_id yet');

  const applicant = await applicantService.getApplicant(client.sumsub_applicant_id, env || client.env);
  const review = applicant?.review;
  if (review?.reviewStatus !== 'completed') {
    console.log(`[Company Client] KYB 尚未出最终结果 (clientId=${clientId}, reviewStatus=${review?.reviewStatus || 'unknown'})`);
    return client;
  }

  const reviewAnswer = review?.reviewResult?.reviewAnswer;
  const kybStatus = reviewAnswer === 'GREEN' ? 'approved' : 'rejected';
  const updated = await companyClientPersist.updateKybStatus(client.sumsub_applicant_id, kybStatus);
  console.log(`[Company Client] KYB 状态已手动刷新 (clientId=${clientId}, kybStatus=${kybStatus})`);
  return updated || client;
}

module.exports = {
  createClient,
  listClients,
  getClient,
  refreshKybStatus,
  updateClient,
  addVaultBinding,
  listVaultBindings,
  deleteVaultBinding,
  handleApplicantReviewedWebhook,
};
