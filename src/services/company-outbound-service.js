'use strict';
/**
 * 出金 Travel Rule 自动化编排 · 场景1：本公司客户 → 外公司客户。
 * Outbound Travel Rule automation orchestration · Scenario 1: our company client → external company client.
 *
 * 供 fireblocks-transaction-service.js 在"出金钱包地址校验通过、通用分支1/2启动之前"调用一次
 * tryHandle()：命中已登记的公司客户（按 Fireblocks Workspace + Vault/地址绑定关系匹配）则本模块
 * 全权接管这笔交易（无论成功、待人工补全还是出错，都返回 handled:true），调用方直接返回，不再
 * 走原有的动态 applicant 查找/创建流程；未命中则返回 handled:false，调用方原样回退到现有分支1/2，
 * 行为完全不变。
 *
 * Called once by fireblocks-transaction-service.js — tryHandle() — after outbound wallet address
 * validation passes and before the generic Branch 1/2 flow starts. On a match against a registered
 * company client (matched by Fireblocks Workspace + Vault/address binding), this module takes full
 * ownership of the transaction (returns handled:true whether it succeeds, needs manual WebSDK
 * completion, or errors out) and the caller returns immediately, skipping the existing dynamic
 * applicant lookup/creation flow. On no match, returns handled:false and the caller falls back to
 * the existing Branch 1/2 flow unchanged.
 */
const companyClientPersist   = require('./company-client-persistence-service');
const automationEventPersist = require('./automation-event-persistence-service');
const counterpartyProfileService = require('./counterparty-profile-service');
const counterpartyDirectoryService = require('./counterparty-directory-service');
const trService        = require('./travel-rule-service');
const trHashSync        = require('./tr-hash-sync-service');
const counterpartyCapture = require('./counterparty-profile-capture-service');
const notify             = require('./notification-service');

const SCENARIO = 'company_out_company';

/** 把 travel_rule_company_clients 行组装成 submitTravelRuleAutomated() 期望的轻量 applicant 对象 */
/** Builds the lightweight applicant object expected by submitTravelRuleAutomated() from a travel_rule_company_clients row */
function toApplicant(client) {
  return {
    id: client.sumsub_applicant_id,
    type: 'company',
    // fullName 是 Sumsub travelRule 提交要求的官方字段名（submitTravelRuleAutomated() 据此读取），
    // 不是自定义的 companyName
    // fullName is the official field name Sumsub's travelRule submission expects (read by
    // submitTravelRuleAutomated()), not a custom companyName
    info: { fullName: client.company_info?.fullName },
  };
}

/**
 * 出金主流程入口。命中已登记客户时返回 { handled: true, ... }（调用方直接返回该结果）；
 * 未命中返回 { handled: false }（调用方回退现有通用分支1/2逻辑）。
 * Outbound main-flow entry point. Returns { handled: true, ... } on a match against a registered
 * client (the caller returns this result directly); returns { handled: false } on no match (the
 * caller falls back to the existing generic Branch 1/2 flow).
 */
async function tryHandle(txnInfo, envName) {
  const client = await companyClientPersist.findClientByVaultOrAddress(
    txnInfo.workspaceId, txnInfo.sourceVaultAccountId, txnInfo.fromWallet
  );
  if (!client) return { handled: false };

  console.log(`[Company Outbound] 命中已登记公司客户 (clientId=${client.id}, applicantId=${client.sumsub_applicant_id}, workspaceId=${txnInfo.workspaceId})`);

  if (client.kyb_status !== 'approved') {
    console.warn(`[Company Outbound] 客户 KYB 尚未通过审核 (clientId=${client.id}, kybStatus=${client.kyb_status})，跳过自动提交`);
    await automationEventPersist.recordEvent({
      scenario: SCENARIO, fbTxnId: txnInfo.txnId, companyClientId: client.id,
      sumsubApplicantId: client.sumsub_applicant_id, fromWallet: txnInfo.fromWallet, toWallet: txnInfo.toWallet,
      amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, matchStatus: 'matched_kyb_pending',
    });
    return { handled: true, action: 'blocked_kyb_pending', applicantId: client.sumsub_applicant_id, txnInfo };
  }

  const applicant = toApplicant(client);

  let counterpartyProfile;
  try {
    counterpartyProfile = await counterpartyProfileService.findProfile({
      applicantId: client.sumsub_applicant_id,
      counterpartyWallet: txnInfo.toWallet,
      env: envName,
    });
  } catch (e) {
    console.warn(`[Company Outbound] 查询受益人档案失败 (clientId=${client.id}):`, e.message);
    counterpartyProfile = null;
  }

  // ── 自动捕获档案未命中：回退查询交易对手地址簿(经用户确认，接受其数据未经 Sumsub 验证的
  // 风险，以换取更高的自动化覆盖率)。txnInfo.toWallet 此时已经是 extractTxnInfo() 按
  // source/destination.type 分派到正确的表(Vault→fireblocks_vault_addresses 或
  // 实时 API,White list→fireblocks_whitelisted_addresses 或实时 API)解析出的真实链上地址，
  // 地址簿按这个已解析地址(而非原始 Fireblocks vault/whitelist id)去匹配。
  // 与自动捕获档案的关键区别：地址簿数据是人工录入、从未经 Sumsub 验证过的，因此匹配来源
  // (matchStatus)记为 'matched_directory_fallback'，与 Sumsub 验证过的 'matched_auto_submitted'
  // 在监控面板上分开展示，保留数据可信来源的可追溯性。
  //
  // No auto-captured profile match: falls back to the counterparty directory (per user
  // confirmation, accepting the risk that its data was never verified by Sumsub, in exchange for
  // higher automation coverage). By this point txnInfo.toWallet is already the real on-chain
  // address resolved by extractTxnInfo() dispatching by source/destination.type to the correct
  // table (Vault → fireblocks_vault_addresses or the live API, Whitelist →
  // fireblocks_whitelisted_addresses or the live API) — the directory is matched against this
  // already-resolved address, not the raw Fireblocks vault/whitelist id. Key difference from the
  // auto-captured profile: directory data is manually entered and never verified by Sumsub, so the
  // match source (matchStatus) is recorded as 'matched_directory_fallback', shown separately from
  // Sumsub-verified 'matched_auto_submitted' on the monitoring panel, preserving traceability of
  // the data's trust source.
  let matchedViaDirectory = false;
  if (!counterpartyProfile) {
    try {
      const directoryEntry = await counterpartyDirectoryService.findEntryByWallet(txnInfo.toWallet, envName);
      if (directoryEntry) {
        counterpartyProfile = {
          counterparty_type: directoryEntry.counterparty_type,
          counterparty_info: directoryEntry.counterparty_info,
          counterparty_vasp_internal_id: directoryEntry.vasp_internal_id,
        };
        matchedViaDirectory = true;
        console.log(`[Company Outbound] 自动捕获档案未命中，回退地址簿命中 (clientId=${client.id}, directoryEntryId=${directoryEntry.id})`);
      }
    } catch (e) {
      console.warn(`[Company Outbound] 查询地址簿失败 (clientId=${client.id}):`, e.message);
    }
  }

  if (counterpartyProfile) {
    const matchStatus = matchedViaDirectory ? 'matched_directory_fallback' : 'matched_auto_submitted';
    try {
      const result = await trService.submitTravelRuleAutomated(applicant, txnInfo, counterpartyProfile, envName);
      const trTxnId = result?.id || result?.txnId || null;
      console.log(`[Company Outbound] 全自动提交成功 (clientId=${client.id}, trTxnId=${trTxnId}, matchStatus=${matchStatus})`);

      try {
        trHashSync.registerPendingSync({ fbTxnId: txnInfo.txnId, applicantId: client.sumsub_applicant_id, env: envName, kytTxnId: trTxnId });
      } catch (_) { /* 静默忽略，不影响主流程返回值 / silently ignore, does not affect the main flow's return value */ }

      await automationEventPersist.recordEvent({
        scenario: SCENARIO, fbTxnId: txnInfo.txnId, companyClientId: client.id,
        sumsubApplicantId: client.sumsub_applicant_id, fromWallet: txnInfo.fromWallet, toWallet: txnInfo.toWallet,
        amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, matchStatus, trTxnId,
      });
      return { handled: true, action: 'company_auto_submit', applicantId: client.sumsub_applicant_id, result, emailSent: false, txnInfo };
    } catch (e) {
      console.error(`[Company Outbound] 全自动提交失败 (clientId=${client.id}):`, e?.response?.data || e.message);
      await automationEventPersist.recordEvent({
        scenario: SCENARIO, fbTxnId: txnInfo.txnId, companyClientId: client.id,
        sumsubApplicantId: client.sumsub_applicant_id, fromWallet: txnInfo.fromWallet, toWallet: txnInfo.toWallet,
        amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, matchStatus: 'error',
        errorMessage: JSON.stringify(e?.response?.data || e.message),
      });
      return { handled: true, action: 'company_auto_submit_error', applicantId: client.sumsub_applicant_id, txnInfo };
    }
  }

  // ── 未命中受益人档案：复用现有分支2 WebSDK 兜底逻辑 ──
  // ── No counterparty profile match: fall back to the existing Branch 2 WebSDK logic ──
  console.log(`[Company Outbound] 无受益人档案，回退 WebSDK 补全 (clientId=${client.id})`);
  let sdkToken = null;
  try {
    const tokenData = await trService.initWebSDKToken(client.external_user_id, txnInfo, envName);
    sdkToken = tokenData.token;
  } catch (e) {
    console.error(`[Company Outbound] WebSDK token 生成失败 (clientId=${client.id}):`, e?.response?.data || e.message);
    await automationEventPersist.recordEvent({
      scenario: SCENARIO, fbTxnId: txnInfo.txnId, companyClientId: client.id,
      sumsubApplicantId: client.sumsub_applicant_id, fromWallet: txnInfo.fromWallet, toWallet: txnInfo.toWallet,
      amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, matchStatus: 'error',
      errorMessage: JSON.stringify(e?.response?.data || e.message),
    });
    return { handled: true, action: 'company_websdk_error', applicantId: client.sumsub_applicant_id, txnInfo };
  }

  try {
    trHashSync.registerPendingSync({ fbTxnId: txnInfo.txnId, applicantId: client.sumsub_applicant_id, env: envName });
  } catch (_) { /* 静默忽略 */ /* silently ignore */ }
  try {
    counterpartyCapture.registerPendingCapture({
      fbTxnId: txnInfo.txnId, applicantId: client.sumsub_applicant_id,
      senderWallet: txnInfo.fromWallet, counterpartyWallet: txnInfo.toWallet,
      currencyCode: txnInfo.currencyCode, cryptoChain: txnInfo.cryptoChain, env: envName,
    });
  } catch (_) { /* 静默忽略 */ /* silently ignore */ }

  let emailSent = false;
  if (client.notify_email) {
    await notify.sendTransactionEmail({ toEmail: client.notify_email, toName: client.company_info?.fullName, sdkToken, txnInfo });
    emailSent = true;
  } else {
    console.warn(`[Company Outbound] 客户未配置 notify_email，跳过发送 (clientId=${client.id})`);
  }

  await automationEventPersist.recordEvent({
    scenario: SCENARIO, fbTxnId: txnInfo.txnId, companyClientId: client.id,
    sumsubApplicantId: client.sumsub_applicant_id, fromWallet: txnInfo.fromWallet, toWallet: txnInfo.toWallet,
    amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, matchStatus: 'matched_websdk_fallback',
    emailSent, emailTo: client.notify_email || null,
  });

  return { handled: true, action: 'company_websdk_fallback', applicantId: client.sumsub_applicant_id, emailSent, emailTo: client.notify_email || null, txnInfo };
}

/**
 * Sumsub Webhook: applicantKytTxnApproved / applicantKytTxnRejected。
 * 按 kytTxnId 命中本场景的自动化事件才处理（未命中说明不是本场景产生的 TR 记录，忽略），
 * 更新最终结果并给该客户的 notify_email 发一封结果通知邮件（步骤5）。
 *
 * Sumsub webhook: applicantKytTxnApproved / applicantKytTxnRejected. Only processed when kytTxnId
 * matches an automation event from this scenario (a miss means the TR record didn't originate from
 * this scenario, ignore). Updates the final outcome and sends a result notification email to the
 * client's notify_email (step 5).
 */
async function handleKytOutcome(payload) {
  const kytTxnId = payload.kytTxnId;
  if (!kytTxnId) return;
  const outcome = payload.type === 'applicantKytTxnApproved' ? 'approved' : 'rejected';

  const event = await automationEventPersist.updateOutcomeByTrTxnId(kytTxnId, { trOutcome: outcome });
  if (!event || !event.company_client_id) return; // 非本场景的 TR 记录 / not a TR record from this scenario

  let client = null;
  try {
    client = await companyClientPersist.getClient(event.company_client_id);
  } catch (e) {
    console.warn(`[Company Outbound] 查询客户失败 (clientId=${event.company_client_id}):`, e.message);
  }
  if (!client?.notify_email) return;

  try {
    await notify.sendAutomationOutcomeEmail({
      toEmail: client.notify_email,
      clientName: client.company_info?.fullName,
      trTxnId: kytTxnId,
      outcome,
      txnInfo: {
        amount: event.amount, currencyCode: event.currency_code,
        fromWallet: event.from_wallet, toWallet: event.to_wallet, txnId: event.fb_txn_id,
      },
    });
    await automationEventPersist.updateOutcomeByTrTxnId(kytTxnId, { emailSent: true, emailTo: client.notify_email });
    console.log(`[Company Outbound] 结果通知邮件已发送 (kytTxnId=${kytTxnId}, outcome=${outcome}, to=${client.notify_email})`);
  } catch (e) {
    console.warn(`[Company Outbound] 结果通知邮件发送失败 (kytTxnId=${kytTxnId}):`, e.message);
  }
}

module.exports = { tryHandle, handleKytOutcome };
