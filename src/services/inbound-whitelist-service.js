'use strict';
/**
 * 入金陌生发送方（地址还没有 Fireblocks 白名单）的后续跟进。流程：
 *   1. 入金发现陌生发送方 → 地址簿建一条「待确认」条目（counterparty-directory-service.js 的
 *      recordPendingInboundSender），并给收款的本公司客户发「请先在 Fireblocks 创建白名单」的通知
 *      （notifyUnwhitelistedSender）。不再在这个时候发带确认链接的邮件——地址还没白名单，对手方身份和
 *      邮箱都没法确定。
 *   2. Fireblocks 推来这个地址的白名单 webhook → 新白名单条目成为正式记录，同槽位的待确认入金条目并入它
 *      （mergePendingIntoWhitelist），再走既有的确认链接邮件（counterparty-confirm-service.js）。
 *   3. 条目确认激活（客户在链接页提交，或管理员在管理页改为已确认且有对手方通知邮箱）→
 *      resumeWaitingTransactions：找出所有还在等这个地址的入金交易，实时向 Sumsub 取 Travel Rule 当前状态，
 *      需要对手方继续操作（onHold / awaitingUser）的，重新生成链接并发给对手方邮箱。
 *   4. 超过 INBOUND_REMINDER_DAYS 天（默认 3，0 关闭）仍未白名单 → 提醒一次（sendDueReminders）。
 *
 * Follow-up for inbound deposits from an unknown sender (an address with no Fireblocks whitelist yet):
 *   1. A deposit from an unknown sender -> a Pending entry is created in the directory
 *      (recordPendingInboundSender in counterparty-directory-service.js) and the receiving company client is
 *      sent a "please create a whitelist in Fireblocks first" notice (notifyUnwhitelistedSender). No email with
 *      a confirmation link goes out at this point — without a whitelist the counterparty's identity and email
 *      can't be determined.
 *   2. Fireblocks pushes the whitelist webhook for this address -> the new whitelist entry becomes the proper
 *      record, the pending inbound entry of the same slot is merged into it (mergePendingIntoWhitelist), and
 *      the existing confirmation-link email goes out (counterparty-confirm-service.js).
 *   3. The entry is confirmed and activated (the client submits on the link page, or an admin sets it
 *      Confirmed with a counterparty notification email on the management page) ->
 *      resumeWaitingTransactions: finds every inbound transaction still waiting on this address, fetches the
 *      live Travel Rule status from Sumsub, and for those needing the counterparty to act (onHold /
 *      awaitingUser) regenerates the link and sends it to the counterparty's email.
 *   4. Still no whitelist after INBOUND_REMINDER_DAYS days (default 3, 0 disables) -> one reminder
 *      (sendDueReminders).
 *
 * 本文件所有对外函数都「绝不抛出」——它们挂在 webhook / 请求主流程之后，任何失败都不能影响主流程。
 * Every exported function here "never throws" — they hang off the webhook / request main flows, and no
 * failure may affect those.
 */
const dbClient = require('./db-client');
const notify = require('./notification-service');
const levelSettings = require('./level-settings-service');
const companyClientPersist = require('./company-client-persistence-service');
const directoryService = require('./counterparty-directory-service');
const confirmService = require('./counterparty-confirm-service');
const trService = require('./travel-rule-service');
const trStatusEvents = require('./tr-status-event-service');
const sumsubClient = require('./sumsub-client');
const requestContext = require('./sumsub-request-context');
const unhostedWallet = require('./unhosted-wallet-service');
const trApplicationNotify = require('./tr-application-notify-service');

const RESUME_EVENT = 'inbound_resume';
const RESUME_LOOKBACK_DAYS = 30;
// Sumsub 里"在等人操作"的两种 review 状态：onHold（例如缺对手方数据）和 awaitingUser（例如对手方 VASP 找不到）
// The two Sumsub review statuses meaning "waiting for someone to act": onHold (e.g. not enough counterparty
// data) and awaitingUser (e.g. counterparty VASP not found)
const WAITING_REVIEW_STATUSES = new Set(['onHold', 'awaitingUser']);

/** 提醒天数：环境变量 INBOUND_REMINDER_DAYS，默认 3，0 表示关闭 / Reminder days: INBOUND_REMINDER_DAYS, default 3, 0 disables */
function reminderDays() {
  const n = parseInt(process.env.INBOUND_REMINDER_DAYS, 10);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}

/**
 * 这笔入金的 Travel Rule 记录现在要不要继续处理（纯函数）：必须是入金，且 Sumsub 里正处于
 * onHold / awaitingUser（在等人操作）。已通过、已拒绝、已完成、已取消、还在审核中的都不动。
 * Should this inbound transaction's Travel Rule record be followed up now (pure): it must be an inbound, and
 * sit in onHold / awaitingUser in Sumsub (waiting for someone to act). Approved, rejected, completed,
 * cancelled and still-under-review ones are left alone.
 */
function decideResumeAction(record) {
  const direction = record?.data?.info?.direction;
  if (direction !== 'in') return { action: 'none', reason: `direction=${direction || 'unknown'}` };
  const reviewStatus = record?.review?.reviewStatus;
  if (!WAITING_REVIEW_STATUSES.has(reviewStatus)) return { action: 'none', reason: `reviewStatus=${reviewStatus || 'unknown'}` };
  return { action: 'remediate', reviewStatus, travelRuleStatus: record?.travelRuleInfo?.status || null };
}

/** 在条目所属租户的 Sumsub 凭证上下文里执行（确认页 / 管理页请求没有租户上下文，要自己建立）
 *  Runs inside the entry's tenant Sumsub credential context (confirm-page / management-page requests carry no
 *  tenant context, so it is established here) */
async function withTenant(entry, fn) {
  if (!entry?.client_id) return fn();
  try { await sumsubClient.ensureDynamicCredential(entry.client_id, entry.env || 'sandbox'); }
  catch (e) { console.warn(`[Inbound Whitelist] 预热租户凭证失败 (clientId=${entry.client_id}):`, e.message); }
  return requestContext.runWithClientId(entry.client_id, fn);
}

async function sendAll(deliveries, build) {
  let sent = 0;
  const errors = [];
  for (const d of deliveries) {
    try { await build(d); sent++; }
    catch (e) {
      const msg = e?.response?.data || e.message;
      errors.push(`${d.toEmail}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
      console.error(`[Inbound Whitelist] 邮件发送失败 (to=${d.toEmail}):`, msg);
    }
  }
  return { sent, errors };
}

/**
 * 步骤1：入金发现陌生发送方 → 通知收款的本公司客户先建白名单（同时抄送完成通知邮箱；没有客户或客户没配邮箱时只发
 * 完成通知邮箱并带 ACTION NEEDED 提示）。每个条目只发一次——调用方只在条目「真正新建」时调用。
 * Step 1: an unknown sender deposited -> tell the receiving company client to whitelist first (with a copy to
 * the completion mailbox; with no client or no client email, the completion mailbox alone with an ACTION
 * NEEDED banner). Once per entry — the caller only invokes it when the entry was "really created".
 */
async function notifyUnwhitelistedSender({ entry, txnInfo, inboundClient }) {
  try {
    if (!dbClient.isConfigured() || !entry?.id) return { action: 'skipped', reason: 'no_db_or_entry' };
    const opsEmail = await levelSettings.getCompletionNotifyEmail();
    const deliveries = confirmService.decideConfirmDeliveries({ client: inboundClient, opsEmail, walletAddress: entry.wallet_address, kind: 'notice' });
    if (!deliveries.length) {
      console.warn(`[Inbound Whitelist] 无任何可用收件人（无客户邮箱、也未配置完成通知邮箱），未发送白名单通知 (entryId=${entry.id})`);
      return { action: 'skipped', reason: 'no_recipient' };
    }
    const info = {
      senderAddress: txnInfo?.fromWallet || entry.wallet_address, network: txnInfo?.cryptoChain || entry.crypto_chain,
      asset: txnInfo?.currencyCode || entry.currency_code, amount: txnInfo?.amount, receivingAddress: txnInfo?.toWallet,
      txnId: txnInfo?.txnId, receivedAt: new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
    };
    const { sent, errors } = await sendAll(deliveries, d => notify.sendUnwhitelistedSenderEmail({ toEmail: d.toEmail, toName: d.toName, info, noticeText: d.noticeText }));
    if (sent) await directoryService.markInboundNoticeSent(entry.id, 'notice');
    console.log(`[Inbound Whitelist] 白名单通知已发送 (entryId=${entry.id}, sent=${sent}/${deliveries.length}, errors=${errors.length})`);
    return { action: 'notified', sent, errors };
  } catch (e) {
    console.warn(`[Inbound Whitelist] notifyUnwhitelistedSender 失败 (entryId=${entry?.id}):`, e.message);
    return { action: 'error', error: e.message };
  }
}

/**
 * 步骤2：新白名单条目到达 → 把同槽位（同 workspace、同资产、同地址、同环境租户）的待确认入金条目并入它。
 * 返回被并入的条目数。不同 workspace 不匹配，留给管理员处理。
 * Step 2: a new whitelist entry arrived -> merges the pending inbound entries of the same slot (same workspace,
 * asset, address, environment and tenant) into it. Returns how many were merged. A different workspace does
 * not match and is left to an admin.
 */
async function mergePendingIntoWhitelist(entry) {
  try {
    const pendings = await directoryService.findPendingInboundForSlot(entry);
    let merged = 0;
    for (const p of pendings) {
      if (await directoryService.supersedeMerged(p.id, entry.id)) merged++;
    }
    if (merged) console.log(`[Inbound Whitelist] 白名单条目 #${entry.id} 已并入 ${merged} 条待确认入金条目`);
    return merged;
  } catch (e) {
    console.warn(`[Inbound Whitelist] mergePendingIntoWhitelist 失败 (entryId=${entry?.id}):`, e.message);
    return 0;
  }
}

/**
 * 步骤3：条目确认激活后，找出所有还在等这个地址的入金交易并继续处理。
 *   - 触发条件：条目已确认、且有对手方通知邮箱（下一步 action 需要它）
 *   - 找交易：入金、同 workspace、同资产、同环境、发送方地址相同（0x 忽略大小写）、已提交 Travel Rule、
 *     仍被冻结或曾被挂起、近 30 天内——不只是「创建这条待确认条目」的那一笔，等待期间的多笔入金都处理
 *   - 对每笔：实时取 Sumsub 记录 → decideResumeAction；需要继续的，调用 handleOnHold({force:true})
 *     （有待处理的钱包归属验证 → 新生成链接发给对手方 + 抄送完成通知邮箱；没有待处理 action → 通用确认链接发给
 *     本公司客户），结果记进 Travel Rule 状态历史（event_type=inbound_resume）
 *   - 幂等：同一 (交易, 条目) 只恢复一次
 * Step 3: after an entry is confirmed and activated, finds every inbound transaction still waiting on this
 * address and follows it up.
 *   - Precondition: the entry is Confirmed and has a counterparty notification email (the next action needs it)
 *   - Finding transactions: inbound, same workspace, asset and environment, the same sender address (0x
 *     case-insensitively), Travel Rule already submitted, still frozen or once put on hold, within 30 days —
 *     not only the one that created the pending entry; every deposit that arrived while waiting is handled
 *   - Per transaction: fetch the live Sumsub record -> decideResumeAction; if it needs follow-up, call
 *     handleOnHold({force:true}) (a pending wallet-ownership verification -> a freshly generated link to the
 *     counterparty plus a copy to the completion mailbox; no pending action -> the generic confirmation link to
 *     the company client), and record the result in the Travel Rule status history (event_type=inbound_resume)
 *   - Idempotent: a given (transaction, entry) is resumed once
 */
async function resumeWaitingTransactions(entry, { trigger = 'confirm' } = {}) {
  try {
    if (!dbClient.isConfigured() || !entry?.id) return { action: 'skipped', reason: 'no_db_or_entry', results: [] };
    if (entry.status !== 'active' || !entry.client_notify_email) return { action: 'skipped', reason: 'not_active_or_no_email', results: [] };
    if (!entry.fireblocks_workspace_id || !entry.currency_code) return { action: 'skipped', reason: 'no_workspace_or_asset', results: [] };

    const found = await dbClient.query(
      `SELECT txn_id, tr_txn_id, env FROM travel_rule_fireblocks_transactions
        WHERE direction = 'in' AND tr_txn_id IS NOT NULL AND (frozen = TRUE OR on_hold_at IS NOT NULL)
          AND workspace_id = $1 AND currency_code = $2 AND env = $3
          AND (from_wallet = $4 OR ($4::VARCHAR ILIKE '0x%' AND lower(from_wallet) = lower($4::VARCHAR)))
          AND created_at > NOW() - ($5 || ' days')::interval
        ORDER BY created_at DESC LIMIT 20`,
      [entry.fireblocks_workspace_id, entry.currency_code, entry.env || 'sandbox', entry.wallet_address, String(RESUME_LOOKBACK_DAYS)]
    );
    const results = [];
    for (const txn of found.rows) {
      const env = txn.env || entry.env || 'sandbox';
      let outcome;
      try {
        const history = await trStatusEvents.listByTxn({ kytTxnId: txn.tr_txn_id });
        if (history.some(e => e.event_type === RESUME_EVENT && String(e.raw_payload?.entryId) === String(entry.id))) {
          results.push({ txnId: txn.txn_id, kytTxnId: txn.tr_txn_id, action: 'skipped', reason: 'already_resumed' });
          continue;
        }
        outcome = await withTenant(entry, async () => {
          const record = await trService.getKytTransaction(txn.tr_txn_id, env);
          const decision = decideResumeAction(record);
          if (decision.action !== 'remediate') return { action: 'none', reason: decision.reason };
          // awaitingUser：交给 notifyAwaitingUser（用户 2026-10-21 的规则）——有待处理的钱包归属验证且对手方邮箱已知
          // （刚确认激活的就是它）→ 发给对手方；其它情况只发完成通知邮箱的内部通知（只带 Sumsub 链接）。
          // onHold 才走下面原有的对手方 / 本公司客户补救。
          // awaitingUser: handed to notifyAwaitingUser (the user's 2026-10-21 rule) — a pending wallet-ownership
          // verification with a known counterparty email (the one just confirmed and activated) -> to the
          // counterparty; anything else -> the internal completion-mailbox notice (Sumsub links only). Only onHold
          // takes the original counterparty / company-client remediation below.
          if (decision.reviewStatus === 'awaitingUser') {
            const n = await trApplicationNotify.notifyAwaitingUser({ kytTxnId: txn.tr_txn_id }, record, env, {
              force: true,
              context: `The counterparty address ${entry.wallet_address} has just been confirmed.`,
            });
            return { action: n.action === 'notified' ? `sent_${n.via}` : n.action, reason: n.reason, emailTo: n.emailTo, hasLink: n.hasLink, reviewStatus: decision.reviewStatus, travelRuleStatus: decision.travelRuleStatus };
          }
          const r = await unhostedWallet.handleOnHold({ kytTxnId: txn.tr_txn_id }, env, { force: true });
          return { action: r?.action || 'unknown', reason: r?.reason, template: r?.template, emailTo: r?.emailTo, reviewStatus: decision.reviewStatus, travelRuleStatus: decision.travelRuleStatus };
        });
        // 只有「真的处理了」或「确认无需处理」才记事件（之后不再重复）；出错的不记，下次保存/提交时还能重试
        // Only "really handled" or "confirmed nothing to do" is recorded (never repeated later); an error is not
        // recorded, so it can be retried on the next save/submit
        if (outcome.action !== 'error') {
          await trStatusEvents.record({
            kytTxnId: txn.tr_txn_id, txnId: txn.txn_id, env, eventType: RESUME_EVENT,
            rawPayload: { entryId: entry.id, trigger, ...outcome },
          });
        }
      } catch (e) {
        outcome = { action: 'error', reason: e?.response?.data ? JSON.stringify(e.response.data) : e.message };
        console.warn(`[Inbound Whitelist] 恢复入金交易失败 (kytTxnId=${txn.tr_txn_id}):`, outcome.reason);
      }
      results.push({ txnId: txn.txn_id, kytTxnId: txn.tr_txn_id, ...outcome });
    }
    if (found.rows.length) console.log(`[Inbound Whitelist] 条目 #${entry.id} 确认激活后检查了 ${found.rows.length} 笔等待中的入金:`, JSON.stringify(results.map(r => `${String(r.kytTxnId).slice(0, 8)}:${r.action}${r.reason ? `(${r.reason})` : ''}`)));
    return { action: 'resumed', results };
  } catch (e) {
    console.warn(`[Inbound Whitelist] resumeWaitingTransactions 失败 (entryId=${entry?.id}):`, e.message);
    return { action: 'error', error: e.message, results: [] };
  }
}

/**
 * 条目确认激活（已确认且有通知邮箱）之后的统一后续动作：
 *   1. 把这个邮箱补到同一个白名单名称（同 workspace）下还没有邮箱的其它记录（已有邮箱的不覆盖）；
 *   2. 对这条记录、以及刚被补上邮箱的每条记录，检查有没有入金交易在等它们的地址（resumeWaitingTransactions，幂等）。
 * 确认页提交、管理页保存、管理员直接录入都走这里。
 * The common follow-up once an entry is confirmed and activated (Confirmed and with a notification email):
 *   1. copies that email to the other records under the same whitelist name (same workspace) that have no email yet
 *      (those that already have one are never overwritten);
 *   2. for this record and every record that just received an email, checks for inbound transactions waiting on
 *      their address (resumeWaitingTransactions, idempotent).
 * Used by the confirm-page submit, the management-page save and an admin's direct entry.
 */
async function afterEntryActivated(entry, trigger) {
  try {
    if (!entry || entry.status !== 'active' || !entry.client_notify_email) return;
    await resumeWaitingTransactions(entry, { trigger });
    const filled = await directoryService.propagateEmailToGroup(entry);
    for (const row of filled) await resumeWaitingTransactions(row, { trigger: 'group_email' });
  } catch (e) {
    console.warn(`[Inbound Whitelist] afterEntryActivated 失败 (entryId=${entry?.id}):`, e.message);
  }
}

/** 触发 afterEntryActivated 但不等待结果（响应不该被它拖慢）；绝不抛出 / Triggers afterEntryActivated without waiting (the response must not be slowed by it); never throws */
function triggerAfterActivated(entry, trigger) {
  afterEntryActivated(entry, trigger).catch(e => console.warn('[Inbound Whitelist] triggerAfterActivated 失败:', e.message));
}

/** 触发步骤3但不等待结果（确认页提交 / 管理页保存的响应不该被它拖慢）；绝不抛出
 *  Triggers step 3 without waiting for the result (a confirm-page submit / management-page save response must
 *  not be slowed by it); never throws */
function triggerResume(entry, trigger) {
  resumeWaitingTransactions(entry, { trigger }).catch(e => console.warn('[Inbound Whitelist] triggerResume 失败:', e.message));
}

/**
 * 步骤4：超过提醒天数仍是待确认的入金条目，补发一次提醒（客户 + 完成通知邮箱；没有客户时只发完成通知邮箱）。
 * Step 4: inbound entries still Pending past the reminder days get one reminder (the client + the completion
 * mailbox; with no client, the completion mailbox alone).
 */
async function sendDueReminders() {
  try {
    const days = reminderDays();
    if (!days) return { action: 'disabled', reminded: 0 };
    const due = await directoryService.listInboundDueForReminder(days);
    if (!due.length) return { action: 'none', reminded: 0 };
    const opsEmail = await levelSettings.getCompletionNotifyEmail();
    let reminded = 0;
    for (const entry of due) {
      const client = entry.company_client_id ? await companyClientPersist.getClient(entry.company_client_id) : null;
      const deliveries = confirmService.decideConfirmDeliveries({ client, opsEmail, walletAddress: entry.wallet_address, kind: 'notice' });
      if (!deliveries.length) { await directoryService.markInboundNoticeSent(entry.id, 'reminder'); continue; } // 没人可发就别每次重试 / nobody to send to: don't retry every run
      const waited = Math.max(Math.floor((Date.now() - new Date(entry.inbound_notice_sent_at).getTime()) / 86400000), days);
      const info = { senderAddress: entry.wallet_address, network: entry.crypto_chain, asset: entry.currency_code, daysWaiting: waited };
      const { sent } = await sendAll(deliveries, d => notify.sendUnwhitelistedSenderEmail({ toEmail: d.toEmail, toName: d.toName, info, reminder: true, noticeText: d.noticeText }));
      if (sent) { await directoryService.markInboundNoticeSent(entry.id, 'reminder'); reminded++; }
    }
    if (reminded) console.log(`[Inbound Whitelist] 已发送 ${reminded} 条未白名单提醒`);
    return { action: 'reminded', reminded };
  } catch (e) {
    console.warn('[Inbound Whitelist] sendDueReminders 失败:', e.message);
    return { action: 'error', error: e.message, reminded: 0 };
  }
}

let reminderTimer = null;
/** 启动提醒定时任务（每 6 小时检查一次；unref 不阻止进程退出）/ Starts the reminder scheduler (checks every 6 hours; unref so it never blocks process exit) */
function startReminderScheduler() {
  if (reminderTimer || !reminderDays()) return;
  reminderTimer = setInterval(() => { sendDueReminders(); }, 6 * 60 * 60 * 1000);
  reminderTimer.unref();
  setTimeout(() => { sendDueReminders(); }, 5 * 60 * 1000).unref();
}

module.exports = {
  notifyUnwhitelistedSender, mergePendingIntoWhitelist, resumeWaitingTransactions, triggerResume,
  afterEntryActivated, triggerAfterActivated,
  sendDueReminders, startReminderScheduler,
  // 纯函数，导出供单测 / pure helpers, exported for unit tests
  decideResumeAction, reminderDays,
};
