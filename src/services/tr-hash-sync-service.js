'use strict';
/**
 * 出金 Travel Rule 链上哈希回传协调器。
 * Outgoing-transfer Travel Rule on-chain hash sync-back coordinator.
 *
 * 用于在两个异步条件都满足后，把区块链交易哈希回传给 Sumsub：
 * Used to sync the blockchain transaction hash back to Sumsub once both async conditions are met:
 *   1. Sumsub 侧 KYT/TR 记录已生成，拿到其 kytTxnId
 *   1. The Sumsub-side KYT/TR record has been generated and its kytTxnId obtained
 *      - 分支1（全自动直接提交）：submitTravelRuleAutomated() 调用成功后立即已知
 *      - Branch 1 (fully automated direct submission): known immediately after submitTravelRuleAutomated() succeeds
 *      - 分支2（WebSDK）：要等 Sumsub 推送 applicantKytTxnCreated Webhook 才知道
 *      - Branch 2 (WebSDK): only known after Sumsub pushes the applicantKytTxnCreated webhook
 *   2. Fireblocks 侧交易链上确认完成，拿到 txnHash
 *   2. The Fireblocks-side transaction has been confirmed on-chain and txnHash obtained
 *      - 要等 Fireblocks 推送 transaction.status.updated（status=COMPLETED）Webhook
 *      - only known after Fireblocks pushes the transaction.status.updated (status=COMPLETED) webhook
 *
 * 2026-08-08：登记表从纯内存 Map（tr-hash-sync-store.js）改为落库持久化
 * （tr-hash-sync-persistence-service.js → travel_rule_hash_sync_pending 表），解决了"服务重启窗口期
 * 内到达的完成 webhook 会丢失登记记录、导致哈希永远回传不了"的已知问题——见该持久化服务文件头注释。
 * 对外的三个函数名/签名保持不变，调用方（company-outbound-service.js、fireblocks-transaction-service.js、
 * fireblocks-routes.js、tr-routes.js）完全不需要跟着改。
 * 2026-08-08: the registration table moved from a plain in-memory Map (tr-hash-sync-store.js) to DB
 * persistence (tr-hash-sync-persistence-service.js -> the travel_rule_hash_sync_pending table),
 * fixing the known issue where a completion webhook arriving during a service-restart window would
 * lose its pending entry, permanently preventing the hash from ever being synced back — see that
 * persistence service file's header comment. The three exported function names/signatures are
 * unchanged, so callers (company-outbound-service.js, fireblocks-transaction-service.js,
 * fireblocks-routes.js, tr-routes.js) need no changes at all.
 */
const trService       = require('./travel-rule-service');
const pendingPersist   = require('./tr-hash-sync-persistence-service');
const fbTxnPersist     = require('./fb-transaction-persistence-service');
const automationEventPersist = require('./automation-event-persistence-service');
const { resolvePendingEntry } = require('./pending-store-utils');
const sumsubClient    = require('./sumsub-client');
const requestContext  = require('./sumsub-request-context');
const trCompletionNotify = require('./tr-completion-notify-service');

/**
 * 两个条件（kyt_txn_id、txn_hash）都已知时才真正调用 Sumsub 回传；只有一个已知时直接返回，
 * 等另一个条件后续到达时（见 handleApplicantKytTxnCreatedWebhook / handleTransactionCompleted）
 * 再次调用本函数才会真正触发。
 * Only actually calls Sumsub to sync back once both conditions (kyt_txn_id, txn_hash) are known;
 * returns immediately if only one is known — this function fires for real once called again after
 * the other condition arrives later (see handleApplicantKytTxnCreatedWebhook /
 * handleTransactionCompleted).
 */
async function syncIfReady(entry) {
  if (!entry?.kyt_txn_id || !entry?.txn_hash) return;

  try {
    if (entry.client_id) await sumsubClient.ensureDynamicCredential(entry.client_id, entry.env);
    await requestContext.runWithClientId(entry.client_id, async () => {
      await trService.updateTravelRuleHash(entry.kyt_txn_id, entry.txn_hash, entry.env);
      // 完成通知邮件——同一个 runWithClientId 上下文里查询交易详情，保证多租户凭证解析正确；
      // 只对出金生效，方向判断在 tr-completion-notify-service.js 内部完成
      // Completion notification email — looked up within the same runWithClientId context so
      // multi-tenant credential resolution is correct; outbound-only, direction check happens inside
      // tr-completion-notify-service.js
      await trCompletionNotify.notifyIfOutboundCompleted(entry.kyt_txn_id, entry.env);
    });
    await pendingPersist.remove(entry.fb_txn_id);
  } catch (e) {
    const detail = e?.response?.data || e.message;
    console.warn(`[TR Hash Sync] 回传失败 (fbTxnId=${entry.fb_txn_id}, kytTxnId=${entry.kyt_txn_id}):`, detail);
    await pendingPersist.markFailed(entry.fb_txn_id, typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
}

/** 登记一条待同步条目（提交出/入金 Travel Rule 记录成功后调用，见各调用方） */
/** Registers a pending-sync entry (called after successfully submitting an outbound/inbound Travel Rule record — see the various callers) */
async function registerPendingSync({ fbTxnId, applicantId, env, kytTxnId = null }) {
  if (!fbTxnId) return;
  const clientId = requestContext.getCurrentClientId();
  await pendingPersist.upsert({ fbTxnId, applicantId, env, clientId, kytTxnId });
}

/**
 * Sumsub Webhook: applicantKytTxnCreated。分支2（WebSDK）场景下用来补全 kytTxnId——提交时还不知道
 * Sumsub 会分配哪个 kytTxnId，只有等用户完成 WebSDK、Sumsub 创建 KYT 记录并推这个 webhook 时才知道。
 * Sumsub webhook: applicantKytTxnCreated. Used in the Branch 2 (WebSDK) scenario to fill in
 * kytTxnId — at submission time it isn't known yet which kytTxnId Sumsub will assign; that's only
 * known once the user completes the WebSDK, Sumsub creates the KYT record, and pushes this webhook.
 */
async function handleApplicantKytTxnCreatedWebhook(payload, envName) {
  const kytTxnId = payload.kytTxnId;
  // applicantId 不再是进入本流程的必要条件——主路径按 payload.kytDataTxnId 直查主键即可定位；
  // applicantId 只在回退路径里才需要，由 resolvePendingEntry() 内部判断
  // applicantId is no longer required to enter this flow — the primary path locates the entry by
  // direct primary-key lookup on payload.kytDataTxnId; applicantId is only needed on the fallback
  // path, which resolvePendingEntry() checks internally
  if (!kytTxnId) return;

  const entry = await resolvePendingEntry({
    payload, kytTxnId, envName,
    getByFbTxnId  : (fbTxnId) => pendingPersist.getPendingByFbTxnId(fbTxnId),
    findCandidates: (applicantId) => pendingPersist.findPendingCandidatesByApplicantId(applicantId),
    getKytTransaction: trService.getKytTransaction,
    logLabel: 'TR Hash Sync',
  });
  if (!entry) return; // 非本系统登记的待同步交易，或消歧失败，忽略 / not a pending sync entry this system registered, or disambiguation failed — ignore

  console.log(`[TR Hash Sync] 已补全 kytTxnId (fbTxnId=${entry.fb_txn_id}, kytTxnId=${kytTxnId})`);
  const updated = await pendingPersist.updateKytTxnId(entry.fb_txn_id, kytTxnId);
  await fbTxnPersist.updateFreezeState(entry.fb_txn_id, { trTxnId: kytTxnId });
  await automationEventPersist.updateTrTxnIdByFbTxnId(entry.fb_txn_id, kytTxnId);
  if (updated) await syncIfReady(updated);
}

/** Fireblocks Webhook: transaction.status.updated（status=COMPLETED）。用来补全 txnHash */
/** Fireblocks webhook: transaction.status.updated (status=COMPLETED). Used to fill in txnHash */
async function handleTransactionCompleted(fbTxnId, txnHash) {
  if (!fbTxnId || !txnHash) return;
  const entry = await pendingPersist.updateTxnHash(fbTxnId, txnHash);
  if (!entry) return; // 非本系统登记的出金 TR 交易，忽略 / not an outgoing TR transaction this system registered — ignore

  console.log(`[TR Hash Sync] 已收到链上哈希 (fbTxnId=${fbTxnId}, txnHash=${txnHash})`);
  await syncIfReady(entry);
}

module.exports = { registerPendingSync, handleApplicantKytTxnCreatedWebhook, handleTransactionCompleted };
