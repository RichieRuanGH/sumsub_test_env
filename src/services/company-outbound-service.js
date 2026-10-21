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
const counterpartyDirectoryService = require('./counterparty-directory-service');
const trService        = require('./travel-rule-service');
const trHashSync        = require('./tr-hash-sync-service');
const counterpartyCapture = require('./counterparty-profile-capture-service');
const notify             = require('./notification-service');
const levelSettings      = require('./level-settings-service');
const trApplicationNotify = require('./tr-application-notify-service');

const SCENARIO = 'company_out_company';

/** 把 travel_rule_company_clients 行组装成 submitTravelRuleAutomated() 期望的轻量 applicant 对象 */
/** Builds the lightweight applicant object expected by submitTravelRuleAutomated() from a travel_rule_company_clients row */
function toApplicant(client) {
  return {
    id: client.sumsub_applicant_id,
    type: 'company',
    // submitTravelRuleAutomated() 读取的是 applicant.info.fullName（Sumsub Travel Rule 数据交换
    // 接口的官方字段名，与创建 Applicant 时 KYB fixedInfo.companyInfo.companyName 是两个不同接口
    // 各自的字段命名——这里用登记时存的公司名字符串填充，两处含义一致，只是字段名不同）。
    // submitTravelRuleAutomated() reads applicant.info.fullName (the official field name for
    // Sumsub's Travel Rule data-exchange endpoint — a different endpoint from Applicant creation,
    // whose KYB payload uses fixedInfo.companyInfo.companyName; the two field names differ but both
    // refer to the same underlying company name string recorded at registration time).
    info: { fullName: client.company_info?.companyName },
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

  console.log(`[Company Outbound] 命中已登记公司客户 (clientId=${client.id}, applicantId=${client.sumsub_applicant_id}, workspaceId=${txnInfo.workspaceId}, kybStatus=${client.kyb_status})`);

  // KYB 审核结果不再作为出金自动化的前置阻塞条件——只要 Sumsub 侧已经有这个客户的 applicantId
  // （客户创建成功那一刻就写入，见 company-client-persistence-service.js 的
  // markApplicantCreated，不依赖 KYB 审核结果），就可以提交 Travel Rule / 绑定 Payment；
  // kyb_status 只在「本公司客户管理」列表上展示审核进度，不再影响本模块的自动化流程（用户已确认此调整）。
  // KYB review outcome is no longer a precondition gate for outbound automation — as long as
  // Sumsub already has this client's applicantId (written the moment the client is created, see
  // markApplicantCreated in company-client-persistence-service.js, independent of the KYB review
  // outcome), Travel Rule submission / Payment binding can proceed; kyb_status now only surfaces
  // review progress on the "Company Client Management" list, no longer gating this module's
  // automation flow (adjustment confirmed by the user).
  if (!client.sumsub_applicant_id) {
    console.warn(`[Company Outbound] 客户尚未创建 Sumsub applicant (clientId=${client.id})，跳过自动提交`);
    await automationEventPersist.recordEvent({
      scenario: SCENARIO, fbTxnId: txnInfo.txnId, companyClientId: client.id,
      sumsubApplicantId: null, fromWallet: txnInfo.fromWallet, toWallet: txnInfo.toWallet,
      amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, matchStatus: 'matched_no_applicant',
    });
    return { handled: true, action: 'blocked_no_applicant', applicantId: null, txnInfo };
  }

  const applicant = toApplicant(client);

  // ── 受益人身份匹配：优先查该 applicant 专属的 Sumsub 验证过的自动捕获档案，未命中则回退
  // 查交易对手地址簿的人工/白名单条目(经用户确认，接受其数据未经 Sumsub 验证的风险，以换取更高的
  // 自动化覆盖率)。三者现已合并存储在 travel_rule_counterparty_directory 一张表里，用 source
  // 字段区分('sumsub_verified' | 'manual' | 'whitelist')，此处按 source 分两步查询即对应这些
  // 可信度不同的数据来源。findEntryByWallet(..., {excludeSumsubVerified:true}) 排除
  // source='sumsub_verified'，'manual' 和 'whitelist' 都保留——不能让"另一个 applicant 那次自动
  // 捕获、与本次交易无关"的 sumsub_verified 记录混进兜底结果，但人工录入和白名单自动同步的条目
  // 属于同一档次的未验证兜底数据，都可以用(2026-08-17 之前这里错写成 manualOnly，白名单同步的
  // 对手方钱包一直命不中，被迫降级走 WebSDK 人工补全，已修复)。
  // txnInfo.toWallet 此时已经是 extractTxnInfo() 按 source/destination.type 分派到正确的表
  // (Vault→fireblocks_vault_addresses 或实时 API，Whitelist→fireblocks_whitelisted_addresses 或
  // 实时 API)解析出的真实链上地址，两步查询都按这个已解析地址(而非原始 Fireblocks vault/whitelist
  // id)去匹配。匹配来源(matchStatus)分别记为 Sumsub 验证过的 'matched_auto_submitted' 与人工/白名单
  // 兜底的 'matched_directory_fallback'，在监控面板上分开展示，保留数据可信来源的可追溯性。
  //
  // Beneficiary identity match: first look up this applicant's own Sumsub-verified auto-captured
  // profile; on a miss, fall back to a manual or whitelist-synced entry in the counterparty
  // directory (per user confirmation, accepting the risk that its data was never verified by
  // Sumsub, in exchange for higher automation coverage). The three are now merged into a single
  // travel_rule_counterparty_directory table, distinguished by the source column
  // ('sumsub_verified' | 'manual' | 'whitelist') — the two-step lookup here corresponds to querying
  // those trust tiers in order. findEntryByWallet(..., {excludeSumsubVerified:true}) excludes
  // source='sumsub_verified' — a sumsub_verified record auto-captured for a different, unrelated
  // applicant must never leak into this fallback result — but staff-entered manual and
  // whitelist-auto-synced entries sit at the same unverified-fallback trust tier and are both
  // eligible (prior to 2026-08-17 this was restricted to manual only, so an already-whitelisted
  // counterparty wallet never matched here and got needlessly downgraded to the WebSDK manual path
  // — now fixed). By this point txnInfo.toWallet is already the real on-chain address
  // resolved by extractTxnInfo() dispatching by source/destination.type to the correct table
  // (Vault → fireblocks_vault_addresses or the live API, Whitelist →
  // fireblocks_whitelisted_addresses or the live API) — both lookups match against this
  // already-resolved address, not the raw Fireblocks vault/whitelist id. Match source (matchStatus)
  // is recorded as Sumsub-verified 'matched_auto_submitted' or manual/whitelist-fallback
  // 'matched_directory_fallback' respectively, shown separately on the monitoring panel, preserving
  // traceability of the data's trust source.
  let matchedEntry;
  try {
    matchedEntry = await counterpartyDirectoryService.findVerifiedProfile({
      applicantId: client.sumsub_applicant_id,
      counterpartyWallet: txnInfo.toWallet,
      env: envName,
      currencyCode: txnInfo.currencyCode,
    });
  } catch (e) {
    console.warn(`[Company Outbound] 查询受益人档案失败 (clientId=${client.id}):`, e.message);
    matchedEntry = null;
  }

  const matchedViaDirectory = !matchedEntry;
  if (!matchedEntry) {
    try {
      matchedEntry = await counterpartyDirectoryService.findEntryByWallet(txnInfo.toWallet, envName, { excludeSumsubVerified: true, currencyCode: txnInfo.currencyCode, workspaceId: txnInfo.workspaceId });
      if (matchedEntry) {
        console.log(`[Company Outbound] 自动捕获档案未命中，回退地址簿命中 (clientId=${client.id}, directoryEntryId=${matchedEntry.id})`);
      }
    } catch (e) {
      console.warn(`[Company Outbound] 查询地址簿失败 (clientId=${client.id}):`, e.message);
      matchedEntry = null;
    }
  }

  const counterpartyProfile = matchedEntry ? {
    counterparty_type: matchedEntry.counterparty_type,
    counterparty_info: matchedEntry.counterparty_info,
    counterparty_vasp_internal_id: matchedEntry.vasp_internal_id,
    counterparty_external_user_id: matchedEntry.external_user_id,
  } : null;

  if (counterpartyProfile) {
    const matchStatus = matchedViaDirectory ? 'matched_directory_fallback' : 'matched_auto_submitted';
    try {
      const result = await trService.submitTravelRuleAutomated(applicant, client.source_key ? { ...txnInfo, sourceKey: client.source_key } : txnInfo, counterpartyProfile, envName);
      const trTxnId = result?.id || result?.txnId || null;
      console.log(`[Company Outbound] 全自动提交成功 (clientId=${client.id}, trTxnId=${trTxnId}, matchStatus=${matchStatus})`);

      try {
        await trHashSync.registerPendingSync({ fbTxnId: txnInfo.txnId, applicantId: client.sumsub_applicant_id, env: envName, kytTxnId: trTxnId });
      } catch (_) { /* 静默忽略，不影响主流程返回值 / silently ignore, does not affect the main flow's return value */ }

      await automationEventPersist.recordEvent({
        scenario: SCENARIO, fbTxnId: txnInfo.txnId, companyClientId: client.id,
        sumsubApplicantId: client.sumsub_applicant_id, fromWallet: txnInfo.fromWallet, toWallet: txnInfo.toWallet,
        amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, matchStatus, trTxnId,
      });
      // trTxnId 补充在顶层（而不仅仅嵌在 result 里），供 fireblocks-routes.js 的 recordEvent() 落库到
      // fb_transaction_persistence_service 的 tr_txn_id 列——与 fireblocks-transaction-service.js 里
      // 通用分支1(direct_submit)的处理方式保持一致，此前这里漏了这一步，导致场景1全自动提交的交易
      // 即便 Sumsub 已经批准，前端交易列表的 TR 状态列也一直显示为空。
      // trTxnId is also surfaced at the top level (not just nested in result) so that
      // fireblocks-routes.js's recordEvent() persists it into fb_transaction_persistence_service's
      // tr_txn_id column — consistent with the generic Branch 1 (direct_submit) handling in
      // fireblocks-transaction-service.js. This step was previously missing here, so a Scenario 1
      // fully-automated submission's TR status column stayed blank on the frontend transaction list
      // even after Sumsub approved it.
      return { handled: true, action: 'company_auto_submit', applicantId: client.sumsub_applicant_id, trTxnId, result, emailSent: false, txnInfo };
    } catch (e) {
      console.error(`[Company Outbound] 全自动提交失败 (clientId=${client.id}):`, e?.response?.data || e.message);
      await automationEventPersist.recordEvent({
        scenario: SCENARIO, fbTxnId: txnInfo.txnId, companyClientId: client.id,
        sumsubApplicantId: client.sumsub_applicant_id, fromWallet: txnInfo.fromWallet, toWallet: txnInfo.toWallet,
        amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, matchStatus: 'error',
        errorMessage: JSON.stringify(e?.response?.data || e.message),
      });
      await trApplicationNotify.notifySubmissionFailed({
        scenario: 'automated_outbound_scenario1', direction: 'out',
        applicantLabel: client.company_info?.companyName, applicantWallet: txnInfo.fromWallet,
        counterpartyLabel: counterpartyProfile.counterparty_info?.fullName, counterpartyWallet: txnInfo.toWallet,
        amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, cryptoChain: txnInfo.cryptoChain,
        errorMessage: JSON.stringify(e?.response?.data || e.message),
      });
      return { handled: true, action: 'company_auto_submit_error', applicantId: client.sumsub_applicant_id, txnInfo };
    }
  }

  // ── 未命中受益人档案：复用现有分支2 WebSDK 兜底逻辑 ──
  // ── No counterparty profile match: fall back to the existing Branch 2 WebSDK logic ──
  console.log(`[Company Outbound] 无受益人档案，回退 WebSDK 补全 (clientId=${client.id})`);
  let sdkUrl = null;
  try {
    const tokenData = await trService.initWebSDKToken(client.external_user_id, { ...txnInfo, levelName: await levelSettings.getTrLevelName() }, envName);
    sdkUrl = trService.resolveSdkUrl(tokenData, 'out');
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
    await trHashSync.registerPendingSync({ fbTxnId: txnInfo.txnId, applicantId: client.sumsub_applicant_id, env: envName });
  } catch (_) { /* 静默忽略 */ /* silently ignore */ }
  try {
    await counterpartyCapture.registerPendingCapture({
      fbTxnId: txnInfo.txnId, applicantId: client.sumsub_applicant_id,
      senderWallet: txnInfo.fromWallet, counterpartyWallet: txnInfo.toWallet,
      currencyCode: txnInfo.currencyCode, cryptoChain: txnInfo.cryptoChain, env: envName,
    });
  } catch (_) { /* 静默忽略 */ /* silently ignore */ }

  let emailSent = false;
  if (client.notify_email) {
    await notify.sendTransactionEmail({ toEmail: client.notify_email, toName: client.company_info?.companyName, sdkUrl, txnInfo });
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

  // Sumsub 在超时/非 200 响应时会重发同一个 webhook——email_sent 反映的是上一次调用留下的状态
  // （本次 updateOutcomeByTrTxnId 只写了 trOutcome 字段，不影响它），已发送过就跳过，避免客户
  // 收到重复的结果通知邮件。对称于 unhosted-wallet-service.js 已有的同类去重。
  // Sumsub retries the same webhook on timeout/non-200 responses — email_sent reflects the state
  // left by a prior call (this call only writes trOutcome, so it doesn't affect the flag). Skip if
  // already sent, avoiding a duplicate outcome email to the client. Mirrors the same class of
  // dedup already done in unhosted-wallet-service.js.
  if (event.email_sent) {
    console.log(`[Company Outbound] 结果通知邮件此前已发送，跳过重复发送 (kytTxnId=${kytTxnId})`);
    return;
  }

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
      clientName: client.company_info?.companyName,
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
