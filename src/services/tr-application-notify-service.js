'use strict';
/**
 * 本项目发起的每一笔 Travel Rule 申请（自动化出入金 + 手动出入金）在 Created/Approved/OnHold/
 * Rejected 四个阶段的内部通知邮件——收件人固定是 Level 配置页设置的 completionNotifyEmail
 * （运营/合规内部邮箱），不是客户。用户在 2026-08-22 明确要求：不论自动化还是手动补单，只要是
 * 我们自己提交/触发的 Travel Rule 记录都要覆盖；跟 Travel Rule 无关的 KYC 类 KYT 事件、以及
 * 对手方 VASP 主动发起的入金预检（不是"我们发起"的）都不算。
 *
 * "是不是本项目发起"的判断复用了"TR实时监控"面板（见 tr-status-event-service.js 的
 * listFiltered()）验证过的同一套规则，按来源分两条路径：
 *   - kytTxnType==='travelRule'（排除 KYC 等无关事件，两条路径都必须满足）
 *   - 且 (kytDataTxnId 是 direct_/manual_in_ 前缀的手动补单  或  kytTxnId 能在
 *     travel_rule_fireblocks_transactions 查到对应真实 Fireblocks 交易)
 *
 * 每种通知各自去重：同一 kytTxnId 只发一次，靠 travel_rule_status_events 里专属的
 * notify_created/notify_approved/notify_onhold/notify_rejected 这几个 event_type 值做标记
 * （与 unhosted-wallet-service.js 的 alreadySentWebSdkLink() 同一套思路），避免 Sumsub webhook
 * 重推导致重复发信。
 *
 * This project's every Travel Rule application (automated + manual, both directions) — internal
 * notification emails at each of the Created/Approved/OnHold/Rejected stages. Recipient is always
 * the fixed completionNotifyEmail configured on the Level Config page (an internal ops/compliance
 * mailbox), never a customer. Per the user's explicit 2026-08-22 requirement: covers every Travel
 * Rule record we ourselves submitted/triggered, whether automated or manually backfilled; excludes
 * KYC-type KYT noise and counterparty-VASP-initiated inbound prechecks (not "initiated by us").
 *
 * "Initiated by this project" reuses the exact rule already validated for the "TR real-time
 * monitor" panel (see listFiltered() in tr-status-event-service.js), split by source:
 *   - kytTxnType==='travelRule' (excludes KYC etc., required either way)
 *   - AND (kytDataTxnId prefixed direct_/manual_in_ (manual backfill) OR kytTxnId resolves to a
 *     real Fireblocks transaction in travel_rule_fireblocks_transactions)
 *
 * Each notification type dedups independently: at most one send per kytTxnId, tracked via
 * dedicated notify_created/notify_approved/notify_onhold/notify_rejected event_type markers in
 * travel_rule_status_events (same approach as alreadySentWebSdkLink() in
 * unhosted-wallet-service.js), avoiding duplicate sends on a Sumsub webhook redelivery.
 */
const notify = require('./notification-service');
const levelSettings = require('./level-settings-service');
const trStatusEvents = require('./tr-status-event-service');
const fbTxnPersist = require('./fb-transaction-persistence-service');
const companyClientPersist = require('./company-client-persistence-service');
const trService = require('./travel-rule-service');

// travelRuleInfo.status 的简短人类可读说明，跟 docs/TR_STATUS_HANDLING.md 保持一致，用于拒绝通知邮件；
// 查不到的值原样展示状态码本身，不因为不在列表里就丢信息。
// Short human-readable descriptions of travelRuleInfo.status, kept consistent with
// docs/TR_STATUS_HANDLING.md, used in the rejection email; a value not in this list is shown as-is,
// never dropped just because it's unlisted.
const STATUS_DESCRIPTIONS = {
  expired: 'Counterparty did not respond within the configured timeout',
  unconfirmedOwnership: 'Counterparty VASP indicated it does not manage this wallet',
  counterpartyUnconfirmedOwnership: 'Received a negative wallet-ownership response from the counterparty',
  counterpartyMismatchedData: 'Counterparty reported a data mismatch after verification',
  counterpartyVaspNotFound: 'Counterparty VASP could not be identified, or the destination is an unhosted wallet',
  counterpartyVaspNotReachable: 'Counterparty VASP was identified but could not be reached via a supported protocol',
  counterpartyVaspGeneralDecline: 'Counterparty VASP explicitly declined this transaction',
  notEnoughCounterpartyData: 'Not enough counterparty information to continue the data exchange',
};

/** 判断这笔 kytTxnId 是不是本项目手动补单产生的（direct-submit / 入金检查StepB） */
/** Determines whether this kytTxnId originated from this project's manual backfill (direct-submit / inbound check Step B) */
function isManualBackfill(payload) {
  const kdid = payload?.kytDataTxnId || '';
  return kdid.startsWith('direct_') || kdid.startsWith('manual_in_');
}

/**
 * "是不是本项目发起"的完整判断——见文件头注释。
 *
 * 2026-08-22 修复：自动化出金场景1（company_auto_submit）实测复现过一次时序竞争——我们自己提交
 * 给 Sumsub 后，Sumsub 几乎立即异步推回 applicantKytTxnCreated webhook，而我们自己往
 * travel_rule_fireblocks_transactions 写入这行记录（fireblocks-routes.js 的 recordEvent()）碰巧
 * 慢了一点点，被 webhook 抢先到达——那一刻查不到对应行，创建通知被误判为"不合格"而跳过（实测
 * 相差 1 秒多，kytTxnId=6a88c5f6d2c3fa8369fd31d1）。之后的 OnHold/Approved/Rejected webhook 因为
 * 到达时间晚得多，那时这行记录早已写好，不受影响——只有 Created 这一步会撞上。加一个有限次数、
 * 短间隔的重试：webhook 处理这条路在调用方 tr-routes.js 里早已经先给 Sumsub 回了 200，重试不会有
 * 超时压力，也不会拖慢 Sumsub 那边的响应。手动补单场景（isManualBackfill 命中）没有这个竞争，直接
 * return，不会多余等待。
 *
 * The full "initiated by this project" determination — see file header comment.
 *
 * Fixed 2026-08-22: a real race was reproduced for automated outbound Scenario 1
 * (company_auto_submit) — right after we submit to Sumsub, it pushes the applicantKytTxnCreated
 * webhook back almost immediately, while our own write into
 * travel_rule_fireblocks_transactions (recordEvent() in fireblocks-routes.js) happened to lag
 * slightly behind and lost the race — at that instant the row didn't exist yet, so the created
 * notification was wrongly judged "not qualifying" and skipped (measured gap: over 1 second,
 * kytTxnId=6a88c5f6d2c3fa8369fd31d1). The later OnHold/Approved/Rejected webhooks arrive much later,
 * by which point the row is long since written — only Created can hit this. Adds a bounded,
 * short-interval retry: by the time this webhook path reaches here, the caller (tr-routes.js) has
 * already responded 200 to Sumsub, so retrying adds no timeout pressure and doesn't slow Sumsub's
 * own response. Manual backfill (isManualBackfill hit) has no such race and returns immediately, no
 * extra wait.
 */
async function isProjectInitiated(payload) {
  if (payload?.kytTxnType !== 'travelRule') return false;
  if (isManualBackfill(payload)) return true;
  if (!payload?.kytTxnId) return false;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const fbTxn = await fbTxnPersist.findByTrTxnId(payload.kytTxnId);
    if (fbTxn) return true;
    if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

/** 去重：这个 kytTxnId 是不是已经发过这种类型的通知了 */
/** Dedup: has this kytTxnId already been sent this notification type */
async function alreadyNotified(kytTxnId, eventType) {
  const history = await trStatusEvents.listByTxn({ kytTxnId });
  return history.some((e) => e.event_type === eventType);
}

async function markNotified(kytTxnId, env, eventType) {
  await trStatusEvents.record({ kytTxnId, env, eventType });
}

async function notifyCreated(payload, record, envName) {
  const kytTxnId = payload?.kytTxnId;
  if (!kytTxnId || !(await isProjectInitiated(payload))) return;
  if (await alreadyNotified(kytTxnId, 'notify_created')) return;

  const toEmail = await levelSettings.getCompletionNotifyEmail();
  if (!toEmail) return; // 未配置，静默跳过 / not configured, silently skip

  try {
    await notify.sendTrApplicationCreatedEmail({ toEmail, record });
    await markNotified(kytTxnId, envName, 'notify_created');
  } catch (e) {
    console.error(`[TR Application Notify] 创建通知邮件发送失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }
}

async function notifyApproved(payload, record, envName) {
  const kytTxnId = payload?.kytTxnId;
  if (!kytTxnId || !(await isProjectInitiated(payload))) return;
  if (await alreadyNotified(kytTxnId, 'notify_approved')) return;

  const toEmail = await levelSettings.getCompletionNotifyEmail();
  if (!toEmail) return;

  try {
    await notify.sendTrApplicationApprovedEmail({ toEmail, record });
    await markNotified(kytTxnId, envName, 'notify_approved');
  } catch (e) {
    console.error(`[TR Application Notify] 通过通知邮件发送失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }
}

async function notifyOnHold(payload, record, envName) {
  const kytTxnId = payload?.kytTxnId;
  if (!kytTxnId || !(await isProjectInitiated(payload))) return;
  if (await alreadyNotified(kytTxnId, 'notify_onhold')) return;

  const toEmail = await levelSettings.getCompletionNotifyEmail();
  if (!toEmail) return;

  const matchedRules = record?.scoringResult?.matchedRules || [];
  const holdReason = matchedRules.filter((r) => r.action === 'onHold').map((r) => r.title).join('; ') || null;
  const pendingActionId = record?.scoringResult?.applicantActions?.[0]?.applicantActionId || null;

  try {
    await notify.sendTrApplicationOnHoldEmail({ toEmail, record, holdReason, pendingActionId });
    await markNotified(kytTxnId, envName, 'notify_onhold');
  } catch (e) {
    console.error(`[TR Application Notify] 挂起通知邮件发送失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }
}

/**
 * Travel Rule 在 Sumsub 里进入 awaitingUser（等待用户操作，例如对手方 VASP 找不到）时的处理（用户 2026-10-21 要求）：
 *   1. 有待处理的**钱包归属验证**，并且对手方通知邮箱已知 → 发给对应的外部客户（对手方），抄送完成通知邮箱
 *      （复用 handleOnHold 的 walletVerification 邮件）。
 *   2. 其它情况（没有钱包归属验证、或对手方邮箱未知）→ 只发给完成通知邮箱的内部通知。这封内部邮件**只提示去
 *      Sumsub 做下一步操作**，只可以附 **Sumsub 自己的链接**（钱包归属验证的 WebSDK 链接，或 Sumsub 返回的通用
 *      确认链接）；不放本项目的链接，也不指向本项目里的任何操作。
 * 每个 kytTxnId 只处理一次（event_type=notify_awaiting_user）。force=true 供入金地址确认激活后重新处理
 * （inbound-whitelist-service.js）：绕过「是否本项目发起」和去重判断，并在内部邮件里写明背景（context）。
 *
 * What happens when a Travel Rule enters awaitingUser in Sumsub (waiting on a user action, e.g. the counterparty
 * VASP was not found) (required by the user on 2026-10-21):
 *   1. A pending **wallet-ownership verification** and a known counterparty notification email -> sent to the
 *      corresponding external client (the counterparty), with a copy to the completion mailbox (reusing
 *      handleOnHold's walletVerification email).
 *   2. Anything else (no wallet-ownership verification, or an unknown counterparty email) -> an internal notice to
 *      the completion mailbox only. That internal email **only points the reader to Sumsub for the next step** and
 *      may only attach a **Sumsub link** (the wallet-ownership WebSDK link, or a generic confirmation link Sumsub
 *      returned); it never carries this project's links or points to any operation inside this project.
 * Once per kytTxnId (event_type=notify_awaiting_user). force=true is for re-handling after an inbound address was
 * confirmed and activated (inbound-whitelist-service.js): it bypasses the "initiated by this project" check and the
 * dedup, and states the background (context) in the internal email.
 * @returns {Promise<{action:string, reason?:string, via?:string, hasLink?:boolean, emailTo?:string}>}
 */
async function notifyAwaitingUser(payload, record, envName, { force = false, context = null } = {}) {
  const kytTxnId = payload?.kytTxnId;
  try {
    if (!kytTxnId) return { action: 'skipped', reason: 'no_kytTxnId' };
    if (!force) {
      if (!(await isProjectInitiated(payload))) return { action: 'skipped', reason: 'not_project_initiated' };
      if (await alreadyNotified(kytTxnId, 'notify_awaiting_user')) return { action: 'skipped', reason: 'already_notified' };
    }

    let rec = record;
    if (!rec) {
      try { rec = await trService.getKytTransaction(kytTxnId, envName); }
      catch (e) { console.warn(`[TR Application Notify] 获取交易详情失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message); }
    }
    const unhosted = require('./unhosted-wallet-service'); // 懒加载：避免加载期互相引用 / lazily required to avoid a load-time cycle
    const actionLink = rec ? await unhosted.generateActionLink(rec, kytTxnId, envName) : null;

    // 1. 钱包归属验证 + 对手方邮箱已知 → 发给对手方（抄送完成通知邮箱）
    // 1. Wallet-ownership verification + a known counterparty email -> to the counterparty (copy to the completion mailbox)
    if (actionLink?.url) {
      const { notifyEntry } = await unhosted.findCounterpartyEntries(rec, envName, kytTxnId);
      if (notifyEntry?.client_notify_email) {
        const r = await unhosted.handleOnHold({ kytTxnId }, envName, { force: true });
        if (r?.action === 'sent') {
          if (!force) await markNotified(kytTxnId, envName, 'notify_awaiting_user');
          return { action: 'notified', via: 'counterparty', hasLink: true, emailTo: r.emailTo };
        }
        console.warn(`[TR Application Notify] awaitingUser 发给对手方未成功 (${r?.action}/${r?.reason || ''})，改发内部通知 (kytTxnId=${kytTxnId})`);
      }
    }

    // 2. 内部通知（只发完成通知邮箱）：只附 Sumsub 的链接
    // 2. Internal notice (completion mailbox only): Sumsub links only
    const toEmail = await levelSettings.getCompletionNotifyEmail();
    if (!toEmail) return { action: 'skipped', reason: 'no_completion_email' };
    // 钱包归属验证链接也要确认确实是 Sumsub 的域名（防御性：内部邮件只允许 Sumsub 链接）
    // The wallet-ownership link is also checked to really be on a Sumsub domain (defensive: the internal email allows Sumsub links only)
    let link = actionLink?.url && unhosted.isSumsubUrl(actionLink.url) ? actionLink : null;
    if (!link && rec && !actionLink?.skip) link = await unhosted.generateSumsubGenericLink(rec, envName);
    const travelRuleStatus = rec?.travelRuleInfo?.status || null;
    await notify.sendTrAwaitingUserEmail({
      toEmail, record: rec, travelRuleStatus,
      statusDescription: STATUS_DESCRIPTIONS[travelRuleStatus] || null,
      pendingActionId: rec?.scoringResult?.applicantActions?.[0]?.applicantActionId || null,
      linkUrl: link?.url || null, linkKind: link?.template || null, context,
    });
    if (!force) await markNotified(kytTxnId, envName, 'notify_awaiting_user');
    return { action: 'notified', via: 'internal', hasLink: !!link?.url, emailTo: toEmail };
  } catch (e) {
    console.error(`[TR Application Notify] awaitingUser 处理失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
    return { action: 'error', reason: e?.response?.data ? JSON.stringify(e.response.data) : e.message };
  }
}

/** 反查客户自己的邮箱，仅用于在拒绝通知邮件正文里展示——查不到就留空，不影响邮件本身发送 */
/** Resolves the customer's own email, shown in the rejection email body only — a miss leaves it blank, doesn't block the email itself */
async function resolveCustomerEmail(record) {
  try {
    const externalUserId = record?.externalUserId;
    if (externalUserId) {
      const client = await companyClientPersist.findClientByExternalUserId(externalUserId);
      if (client?.notify_email) return client.notify_email;
    }
    const fbTxn = await fbTxnPersist.findByTrTxnId(record?.id);
    if (fbTxn?.user_email) return fbTxn.user_email;
  } catch (e) {
    console.warn('[TR Application Notify] 反查客户邮箱失败:', e.message);
  }
  return null;
}

async function notifyRejected(payload, record, envName) {
  const kytTxnId = payload?.kytTxnId;
  if (!kytTxnId || !(await isProjectInitiated(payload))) return;
  if (await alreadyNotified(kytTxnId, 'notify_rejected')) return;

  const toEmail = await levelSettings.getCompletionNotifyEmail();
  if (!toEmail) return;

  const statusCode = record?.travelRuleInfo?.status || null;
  const rejectReason = statusCode
    ? `${statusCode} — ${STATUS_DESCRIPTIONS[statusCode] || 'See Sumsub dashboard for details'}`
    : null;
  const customerEmail = await resolveCustomerEmail(record);

  try {
    await notify.sendTrApplicationRejectedEmail({ toEmail, record, customerEmail, rejectReason });
    await markNotified(kytTxnId, envName, 'notify_rejected');
  } catch (e) {
    console.error(`[TR Application Notify] 拒绝通知邮件发送失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }
}

/**
 * 提交阶段本身就失败（Sumsub 连交易记录/kytTxnId 都没建成功）的通知——覆盖 Created/Approved/
 * OnHold/Rejected 四个 webhook 驱动的通知永远够不到的盲区，那四个的前置条件都是"先有 kytTxnId"，
 * 而提交失败根本拿不到这个 ID。四个提交入口（手动出金/手动入金/自动化出金场景1、通用分支1/
 * 自动化入金两次失败）各自在自己的 catch 块里直接调用本函数，不经过 handleTrWebhookPayload()。
 * 不做"是否本项目发起"判断（调用方本身就是本项目的四个提交入口，不存在对手方触发的可能）、
 * 也不去重（每次真实的提交尝试失败都是独立事件，不存在 webhook 重推的概念）。
 *
 * Notification for when the submission itself fails (Sumsub never even created a transaction
 * record / kytTxnId) — covers the blind spot the four webhook-driven notifications
 * (Created/Approved/OnHold/Rejected) can never reach, since all four require a kytTxnId to exist
 * first, and a failed submission never gets one. The four submission entry points (manual outbound
 * / manual inbound / automated outbound Scenario 1 & generic Branch 1 / automated inbound's second
 * failure) each call this directly from their own catch block, bypassing
 * handleTrWebhookPayload() entirely. No "initiated by this project" check (the callers are
 * themselves this project's four submission entry points — there's no possibility of a
 * counterparty-triggered call here) and no dedup (each real submission failure is its own distinct
 * event — there's no webhook-redelivery concept to guard against).
 */
async function notifySubmissionFailed({
  scenario, direction, errorMessage,
  applicantLabel, applicantWallet, counterpartyLabel, counterpartyWallet,
  amount, currencyCode, cryptoChain,
}) {
  const toEmail = await levelSettings.getCompletionNotifyEmail();
  if (!toEmail) return;
  try {
    await notify.sendTrSubmissionFailedEmail({
      toEmail, scenario, direction, errorMessage,
      applicantLabel, applicantWallet, counterpartyLabel, counterpartyWallet,
      amount, currencyCode, cryptoChain,
    });
  } catch (e) {
    console.error(`[TR Application Notify] 提交失败通知邮件发送失败 (scenario=${scenario}):`, e?.response?.data || e.message);
  }
}

/**
 * TR 记录被人工取消（POST /txns/:txnId/cancel 成功）后的通知——cancelled 不是 Sumsub 推 webhook
 * 告诉我们的，是调用取消接口成功那一刻才知道，所以由 tr-routes.js 的 cancel 路由在取消成功后
 * 直接调用，不经过 handleTrWebhookPayload()。调用方本身就是操作员对着本项目自己的交易点取消，
 * 不存在"是不是本项目发起"的疑问，跳过 isProjectInitiated() 判断；去重仍然保留——同一笔交易
 * 理论上不应该被取消两次，但防止 Sumsub 一侧偶发重复响应导致的重复调用。
 *
 * Notification for when a TR record is manually cancelled (POST /txns/:txnId/cancel succeeds) —
 * cancellation isn't something Sumsub pushes a webhook to tell us about, we only know the instant
 * the cancel call itself succeeds, so the cancel route in tr-routes.js calls this directly right
 * after, bypassing handleTrWebhookPayload(). The caller is by definition an operator cancelling one
 * of this project's own transactions, so there's no "initiated by this project" question —
 * isProjectInitiated() is skipped; dedup is still kept — a transaction shouldn't be cancellable
 * twice, but this guards against an occasional duplicate call on Sumsub's side.
 */
async function notifyCancelled(kytTxnId, record, envName) {
  if (!kytTxnId) return;
  if (await alreadyNotified(kytTxnId, 'notify_cancelled')) return;

  const toEmail = await levelSettings.getCompletionNotifyEmail();
  if (!toEmail) return;

  try {
    await notify.sendTrApplicationCancelledEmail({ toEmail, record });
    await markNotified(kytTxnId, envName, 'notify_cancelled');
  } catch (e) {
    console.error(`[TR Application Notify] 取消通知邮件发送失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }
}

// 2026-09-23 已移除：notifyInboundPrecheckReleased() / notifyInboundPrecheckMismatch()
//   这两个函数只服务于 F-19 对手方预检匹配的两种结果（inbound_precheck_released /
//   inbound_precheck_mismatch）。该流程已整体停用，fireblocks-transaction-service.js 不再产生
//   这两个 action，函数随之失去调用方。其中 mismatch 那封邮件正是误冻结事故里标题写 Inbound、
//   正文 Direction 却是 OUT 的那一封——正文由脏数据指向的出金记录渲染而来。
// Removed 2026-09-23: notifyInboundPrecheckReleased() / notifyInboundPrecheckMismatch(), which
//   served only the two F-19 precheck-match outcomes. That flow is retired,
//   fireblocks-transaction-service.js no longer produces either action, and the functions lost
//   their callers. The mismatch email was the one in the wrongful-freeze incident whose subject
//   said Inbound while its body showed Direction: OUT, rendered from the outbound record the
//   polluted row pointed at.

module.exports = {
  isProjectInitiated, notifyCreated, notifyApproved, notifyOnHold, notifyAwaitingUser, notifyRejected,
  notifySubmissionFailed, notifyCancelled,
};
