'use strict';
/**
 * 出金 Travel Rule · Unhosted Wallet 钱包所有权验证协调器。
 * Outbound Travel Rule · Unhosted Wallet ownership-verification coordinator.
 *
 * 官方流程（见 https://docs.sumsub.com/docs/unhosted-wallet-verification）：
 * 出金 TR 提交后，Sumsub 自动执行 VASP Attribution；未识别到对方 VASP 时判定为 Unhosted Wallet，
 * 交易转入 applicantKytOnHold，需生成外部 WebSDK 验证链接发给发送方（我方客户）证明其对收款钱包
 * 的所有权，验证结果最终仍以 applicantKytTxnApproved/Rejected 收尾——这两个结果已由
 * freeze-coordinator-service.js / company-outbound-service.js 处理，本文件不重复处理。
 *
 * Official flow (see https://docs.sumsub.com/docs/unhosted-wallet-verification): after an
 * outbound TR is submitted, Sumsub automatically runs VASP Attribution; when no counterparty VASP
 * is identified, the wallet is judged unhosted and the transaction moves to applicantKytOnHold —
 * an external WebSDK verification link must be generated and sent to the sender (our own client)
 * to prove ownership of the receiving wallet. The eventual verification outcome still lands as
 * applicantKytTxnApproved/Rejected, both of which are already handled by
 * freeze-coordinator-service.js / company-outbound-service.js — this file does not duplicate that.
 *
 * 本模块不新建任何数据表/内存 store：接收方邮箱通过复用已有的两条持久化查询解析——
 * This module creates no new tables/in-memory stores: the recipient email is resolved by reusing
 * two already-existing persistence lookups:
 *   1. 出金自动化场景1（本公司客户）：automation-event-persistence-service.getByTrTxnId() → company_client_id → notify_email
 *   2. 通用分支1/2（fireblocks-transaction-service.js 的动态 applicant 流程）：fb-transaction-persistence-service.findByTrTxnId() → user_email
 * 两者都查不到时静默放弃发送（只 console.warn），不影响 webhook 主流程。
 */
const trService              = require('./travel-rule-service');
const notify                  = require('./notification-service');
const automationEventPersist  = require('./automation-event-persistence-service');
const companyClientPersist    = require('./company-client-persistence-service');
const fbTxnPersist            = require('./fb-transaction-persistence-service');

// 已处理过的 kytTxnId（避免 Sumsub webhook 重发导致重复发送验证邮件）。
// 与 freeze-store.js / tr-hash-sync-store.js 同一约定：纯内存，服务重启即丢失——
// 最坏情况是重启窗口期内重发一次验证邮件，不影响合规结果本身。
// kytTxnIds already handled (avoids duplicate verification emails on Sumsub webhook retries).
// Same convention as freeze-store.js / tr-hash-sync-store.js: plain in-memory, lost on restart —
// worst case is one duplicate email sent across a restart window, does not affect the compliance
// outcome itself.
const handledKytTxnIds = new Set();

/** 判断 KYT 交易详情是否被标记为 Unhosted Wallet（typedTags 优先，paymentMethod.type 兜底） */
/** Determines whether a KYT transaction record is flagged Unhosted Wallet (typedTags first, paymentMethod.type as fallback) */
function isUnhostedWallet(record) {
  const tagged = (record?.typedTags || []).some(t => /unhosted/i.test(t?.label || ''));
  if (tagged) return true;
  return record?.data?.counterparty?.paymentMethod?.type === 'unhostedWallet';
}

/** 解析验证邮件的收件人（姓名 + 邮箱），依次尝试公司出金自动化场景 → 通用出金分支1/2场景 */
/** Resolves the verification email's recipient (name + email), trying the company-outbound automation scenario then the generic Branch 1/2 scenario in order */
async function resolveRecipient(kytTxnId) {
  try {
    const event = await automationEventPersist.getByTrTxnId(kytTxnId);
    if (event?.company_client_id) {
      const client = await companyClientPersist.getClient(event.company_client_id);
      if (client?.notify_email) return { email: client.notify_email, name: client.company_info?.companyName };
    }
  } catch (e) {
    console.warn(`[Unhosted Wallet] 查询公司客户收件人失败 (kytTxnId=${kytTxnId}):`, e.message);
  }

  // 通用分支1/2场景：命中的只是 fbTxn 记录，不是已登记公司客户，没有可信的姓名来源可用——
  // name 不填，邮件模板统一显示 "Customer"，不使用 fbTxn.user_id（内部标识，不是姓名）
  // Generic Branch 1/2 scenario: only an fbTxn record is matched, not a registered company client
  // — no trustworthy name source is available; name is left unset so the email template uniformly
  // shows "Customer", instead of fbTxn.user_id (an internal identifier, not a name)
  const fbTxn = await fbTxnPersist.findByTrTxnId(kytTxnId);
  if (fbTxn?.user_email) return { email: fbTxn.user_email, name: undefined };

  return null;
}

/**
 * Sumsub Webhook: applicantKytOnHold。只处理"我方出金交易因 Unhosted Wallet 被 Sumsub 挂起"这一种
 * 场景，其余 on-hold 原因（如入金预检交叉核对）均由既有的 incomingTransfer.handleOnHold /
 * freezeCoordinator.handleTrStatusChange 并列处理，互不干扰。
 *
 * Sumsub webhook: applicantKytOnHold. Only handles the specific case of "our outbound transaction
 * put on hold by Sumsub due to an Unhosted Wallet" — all other on-hold reasons (e.g. inbound
 * precheck cross-validation) are handled in parallel by the existing
 * incomingTransfer.handleOnHold / freezeCoordinator.handleTrStatusChange, without interference.
 */
async function handleOnHold(payload, envName) {
  const kytTxnId = payload.kytTxnId;
  if (!kytTxnId || handledKytTxnIds.has(kytTxnId)) return;

  let record;
  try {
    record = await trService.getKytTransaction(kytTxnId, envName);
  } catch (e) {
    console.warn(`[Unhosted Wallet] 获取交易详情失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
    return;
  }

  if (record?.data?.info?.direction !== 'out') return; // 非出金交易，不属于本场景 / not outbound, out of scope
  if (!isUnhostedWallet(record)) return;               // on-hold 另有原因（非 Unhosted Wallet）/ on-hold for a different reason

  const applicantActionId = record.scoringResult?.applicantActions?.[0]?.applicantActionId;
  const externalActionId  = record.scoringResult?.applicantActions?.[0]?.externalActionId;
  if (!applicantActionId) {
    console.warn(`[Unhosted Wallet] 未能从交易详情解析出 applicantActionId (kytTxnId=${kytTxnId})`);
    return;
  }

  let action;
  try {
    action = await trService.getApplicantAction(applicantActionId, envName);
  } catch (e) {
    console.warn(`[Unhosted Wallet] 获取 Action 详情失败 (kytTxnId=${kytTxnId}, actionId=${applicantActionId}):`, e?.response?.data || e.message);
    return;
  }

  if (action?.review?.reviewStatus === 'completed') {
    console.log(`[Unhosted Wallet] Action 已完成验证，无需发送链接 (kytTxnId=${kytTxnId})`);
    return;
  }

  const levelName      = action?.review?.levelName;
  const externalUserId = record.externalUserId;
  if (!levelName || !externalUserId) {
    console.warn(`[Unhosted Wallet] 缺少 levelName/externalUserId，无法生成验证链接 (kytTxnId=${kytTxnId})`);
    return;
  }

  let linkData;
  try {
    linkData = await trService.generateWebSDKLink({ levelName, externalUserId, externalActionId }, envName);
  } catch (e) {
    console.warn(`[Unhosted Wallet] 生成 WebSDK 链接失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
    return;
  }

  const recipient = await resolveRecipient(kytTxnId);
  if (!recipient?.email) {
    console.warn(`[Unhosted Wallet] 未找到可用通知邮箱，跳过发送 (kytTxnId=${kytTxnId})`);
    handledKytTxnIds.add(kytTxnId); // 已尝试处理过，避免每次 webhook 重发都重新查一遍
    return;
  }

  await notify.sendWalletVerificationEmail({
    toEmail : recipient.email,
    toName  : recipient.name,
    sdkUrl  : linkData.url,
    txnInfo : {
      amount      : record.data?.info?.amount,
      currencyCode: record.data?.info?.currencyCode,
      fromWallet  : record.data?.applicant?.paymentMethod?.accountId,
      toWallet    : record.data?.counterparty?.paymentMethod?.accountId,
      txnId       : record.data?.txnId,
    },
  });

  // 命中公司出金自动化场景时，把监控面板的 tr_outcome 推进为 on_hold（复用既有更新函数，
  // 前端 renderCompanyAutomationEvents 已支持 on_hold 徽标，无需新增任何前端代码）
  // When this matches the company-outbound automation scenario, advances the monitoring panel's
  // tr_outcome to on_hold (reusing the existing update function — the frontend's
  // renderCompanyAutomationEvents already supports the on_hold badge, no new frontend code needed)
  await automationEventPersist.updateOutcomeByTrTxnId(kytTxnId, { trOutcome: 'on_hold' });

  handledKytTxnIds.add(kytTxnId);
  console.log(`[Unhosted Wallet] 验证链接已发送 (kytTxnId=${kytTxnId}, to=${recipient.email})`);
}

module.exports = { handleOnHold };
