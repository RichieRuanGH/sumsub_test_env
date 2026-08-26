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

/**
 * 入金：命中对手方 VASP 主动发起的 Incoming Transfer Request 预检记录，且已确认归属+批准
 * → fireblocks-transaction-service.js 直接放行、不冻结（action: 'inbound_precheck_released'）。
 * 2026-08-26 按用户要求新增：这类事件此前完全没有留痕——合规判定在资金到账前就已经通过
 * applicantKytTxnApproved webhook 完成，而上面 isProjectInitiated() 要求 kytTxnId 能在
 * travel_rule_fireblocks_transactions 查到，对手方发起的预检永远查不到，因而被当噪音过滤掉，
 * 运营无法得知已有资金落地——所以本函数不复用/不判断 isProjectInitiated()，调用方
 * （fireblocks-routes.js）本身就是在处理一笔已确认属于这个场景的真实 Fireblocks 入账事件。
 *
 * 落地两件事：
 *   1. 写一条监控面板可见的 travel_rule_status_events 记录（event_type='inbound_precheck_released'，
 *      rawPayload 自带 kytTxnType='travelRule' 标记，不依赖也不等待其它行的写入时序），
 *      标记"对方已提供并通过"的状态说明——见 tr-status-event-service.js listFiltered() 的过滤规则
 *      为此新增的第三个 OR 分支
 *   2. 发一封通知邮件到配置的完成通知邮箱——record（完整 Sumsub KYT 详情）查询失败不影响发信，
 *      退回 result.txnInfo 里已有的字段
 *
 * Inbound: matched a counterparty-VASP-initiated Incoming Transfer Request precheck that was already
 * ownership-confirmed + approved → fireblocks-transaction-service.js releases it outright without
 * freezing (action: 'inbound_precheck_released'). Added 2026-08-26 per the user's request: this class
 * of event previously left zero trace — the compliance decision completes before funds arrive, via
 * the applicantKytTxnApproved webhook, while isProjectInitiated() above requires the kytTxnId to
 * resolve in travel_rule_fireblocks_transactions, which a counterparty-initiated precheck never will,
 * so it was filtered out as noise and ops had no idea funds had landed — so this function doesn't
 * reuse/check isProjectInitiated() at all; the caller (fireblocks-routes.js) is itself already
 * handling a real Fireblocks deposit event confirmed to belong to this scenario.
 *
 * Does two things:
 *   1. Writes a monitor-panel-visible travel_rule_status_events row
 *      (event_type='inbound_precheck_released', rawPayload carrying its own kytTxnType='travelRule'
 *      marker, not depending on/waiting for any other row's write timing) — marking the "counterparty
 *      already provided and passed" status; see the third OR branch added for this in
 *      listFiltered()'s filter rule in tr-status-event-service.js
 *   2. Sends a notification email to the configured completion-notify mailbox — a failed record (the
 *      full Sumsub KYT detail) lookup doesn't block sending, falling back to whatever's already on
 *      result.txnInfo
 */
async function notifyInboundPrecheckReleased(result, envName) {
  const kytTxnId = result?.trTxnId;
  if (!kytTxnId) return;
  if (await alreadyNotified(kytTxnId, 'notify_precheck_released')) return;

  const ti = result.txnInfo || {};
  try {
    await trStatusEvents.record({
      kytTxnId, txnId: ti.txnId || null, env: envName,
      eventType: 'inbound_precheck_released',
      reviewStatus: 'approvedPrecheck', reviewAnswer: 'GREEN',
      rawPayload: { kytTxnType: 'travelRule', source: 'inbound_precheck_released' },
      applicantId: result.sumsubApplicantId || null,
      fbTxnId: ti.txnId || null,
      direction: 'in', travelRuleStatus: 'completed',
    });
  } catch (e) {
    console.warn(`[TR Application Notify] 入金预检放行监控记录写入失败 (kytTxnId=${kytTxnId}):`, e.message);
  }

  const toEmail = await levelSettings.getCompletionNotifyEmail();
  if (!toEmail) return;

  let record = null;
  try {
    record = await trService.getKytTransaction(kytTxnId, envName);
  } catch (e) {
    console.warn(`[TR Application Notify] 入金预检放行邮件查详情失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }

  try {
    await notify.sendTrInboundPrecheckReleasedEmail({ toEmail, record, result });
    await markNotified(kytTxnId, envName, 'notify_precheck_released');
  } catch (e) {
    console.error(`[TR Application Notify] 入金预检放行通知邮件发送失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }
}

/**
 * 入金：命中了对手方 VASP 主动发起的预检记录，但未确认归属/被拒绝/仍待定，资金却仍然到账
 * → fireblocks-transaction-service.js 已冻结并打上 complianceFlag（action:
 * 'inbound_precheck_mismatch'），需要人工尽快复核决定解冻还是没收。按用户明确要求：这里只发通知
 * 邮件，不写监控面板记录、不改变现有的冻结/合规标记逻辑本身（那部分已经在
 * fireblocks-transaction-service.js 里正确处理，此前完全静默，运营只能靠自己去前端翻）。
 *
 * Inbound: matched a counterparty-VASP-initiated precheck record, but it was
 * unconfirmed-ownership/rejected/still-pending, and funds arrived anyway →
 * fireblocks-transaction-service.js has already frozen it and set complianceFlag (action:
 * 'inbound_precheck_mismatch'), needing prompt manual review to decide whether to unfreeze or
 * forfeit. Per the user's explicit request: this only sends a notification email — no monitor-panel
 * row, no change to the existing freeze/compliance-flag logic itself (already handled correctly in
 * fireblocks-transaction-service.js; previously silent, leaving ops to discover it only by manually
 * checking the frontend).
 */
async function notifyInboundPrecheckMismatch(result, envName) {
  const kytTxnId = result?.trTxnId;
  if (!kytTxnId) return;
  if (await alreadyNotified(kytTxnId, 'notify_precheck_mismatch')) return;

  const toEmail = await levelSettings.getCompletionNotifyEmail();
  if (!toEmail) return;

  let record = null;
  try {
    record = await trService.getKytTransaction(kytTxnId, envName);
  } catch (e) {
    console.warn(`[TR Application Notify] 入金合规复核邮件查详情失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }

  try {
    await notify.sendTrInboundPrecheckComplianceReviewEmail({ toEmail, record, result });
    await markNotified(kytTxnId, envName, 'notify_precheck_mismatch');
  } catch (e) {
    console.error(`[TR Application Notify] 入金合规复核通知邮件发送失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }
}

module.exports = {
  isProjectInitiated, notifyCreated, notifyApproved, notifyOnHold, notifyRejected,
  notifySubmissionFailed, notifyCancelled,
  notifyInboundPrecheckReleased, notifyInboundPrecheckMismatch,
};
