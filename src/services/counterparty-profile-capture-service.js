'use strict';
/**
 * 出金受益人档案捕获协调器。
 * Outbound counterparty (beneficiary) profile capture coordinator.
 *
 * 分支2（WebSDK）提交后登记待捕获条目，等 Sumsub 依次推送
 * After Branch 2 (WebSDK) submission, registers a pending capture entry, then waits for Sumsub to push, in order,
 * applicantKytTxnCreated（补全 kytTxnId）→ applicantKytTxnApproved（审核通过，
 * applicantKytTxnCreated (to fill in kytTxnId) → applicantKytTxnApproved (approved,
 * 此时去 GET 完整 KYT 记录，提取受益人身份 + 对方 VASP internalId 并持久化）。
 * at which point it GETs the full KYT record, extracts the counterparty identity + counterparty VASP internalId, and persists them).
 *
 * 模式与 tr-hash-sync-service.js 完全一致；与同一事件里已有的
 * The pattern is identical to tr-hash-sync-service.js; it runs alongside the existing
 * freeze-coordinator-service.js / tr-hash-sync-service.js 处理并列执行，互不干扰。
 * freeze-coordinator-service.js / tr-hash-sync-service.js handling for the same event, without interfering with each other.
 */
const captureStore    = require('./counterparty-profile-capture-store');
const profileService  = require('./counterparty-profile-service');
const { sumsubGet }   = require('./sumsub-client');
const { findPendingByApplicantId } = require('./pending-store-utils');

/**
 * 出金分支2提交后登记待捕获条目。
 * Registers a pending capture entry after outbound Branch 2 submission.
 */
function registerPendingCapture({ fbTxnId, applicantId, senderWallet, counterpartyWallet, currencyCode, cryptoChain, env }) {
  if (!fbTxnId) return;
  captureStore.set(fbTxnId, {
    fbTxnId, applicantId, senderWallet, counterpartyWallet, currencyCode, cryptoChain, env,
    kytTxnId: null,
  });
}

/** Sumsub Webhook: applicantKytTxnCreated（用来补全 kytTxnId） */
/** Sumsub Webhook: applicantKytTxnCreated (used to fill in kytTxnId) */
async function handleApplicantKytTxnCreatedWebhook(payload) {
  const applicantId = payload.applicantId;
  const kytTxnId     = payload.kytTxnId;
  if (!applicantId || !kytTxnId) return;

  const entry = findPendingByApplicantId(captureStore, applicantId);
  if (!entry) return; // 非本系统待捕获的出金交易，忽略 / not an outbound transaction pending capture in this system, ignore

  entry.kytTxnId = kytTxnId;
  console.log(`[Counterparty Capture] 已补全 kytTxnId (fbTxnId=${entry.fbTxnId}, kytTxnId=${kytTxnId})`);
}

/** Sumsub Webhook: applicantKytTxnApproved（审核通过 → 拉取完整记录并持久化受益人档案） */
/** Sumsub Webhook: applicantKytTxnApproved (approved → fetch the full record and persist the counterparty profile) */
async function handleApplicantKytTxnApprovedWebhook(payload) {
  const kytTxnId = payload.kytTxnId;
  if (!kytTxnId) return;

  const entry = [...captureStore.values()].find(e => e.kytTxnId === kytTxnId);
  if (!entry) return; // 非本系统待捕获的出金交易（例如入金/其他 TR 记录），忽略 / not an outbound transaction pending capture in this system (e.g. inbound / other TR records), ignore

  try {
    const record = await sumsubGet(`/resources/kyt/txns/${encodeURIComponent(kytTxnId)}`, entry.env);
    const counterparty = record?.counterparty;
    if (!counterparty) {
      console.warn(`[Counterparty Capture] KYT 记录中没有 counterparty 字段 (kytTxnId=${kytTxnId})，跳过保存`);
      return;
    }

    await profileService.saveProfile({
      applicantId       : entry.applicantId,
      senderWallet      : entry.senderWallet,
      counterpartyWallet: entry.counterpartyWallet,
      counterpartyType  : counterparty.type || 'individual',
      // Sumsub 返回的 KYT 记录里公司名字段是 fullName（官方字段名），不是 companyName——之前这里
      // 读错字段名，导致捕获的公司类型受益人档案里公司名一直是 undefined，见 submitTravelRuleAutomated()
      // 同一次修正里的说明
      // Sumsub's KYT record response uses fullName (the official field name) for the company name,
      // not companyName — this used to read the wrong field, so captured company-type counterparty
      // profiles always ended up with an undefined company name; see the note alongside this same
      // fix in submitTravelRuleAutomated()
      counterpartyInfo  : counterparty.type === 'company'
        ? { fullName: counterparty.fullName }
        : { firstName: counterparty.firstName, lastName: counterparty.lastName },
      counterpartyVaspInternalId: counterparty.institutionInfo?.internalId || null,
      currencyCode: entry.currencyCode,
      cryptoChain : entry.cryptoChain,
      env         : entry.env,
    });
  } catch (e) {
    console.warn(`[Counterparty Capture] 获取 KYT 记录失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  } finally {
    captureStore.delete(entry.fbTxnId);
  }
}

module.exports = {
  registerPendingCapture,
  handleApplicantKytTxnCreatedWebhook,
  handleApplicantKytTxnApprovedWebhook,
};
