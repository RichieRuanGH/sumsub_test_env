'use strict';
/**
 * 出金 Travel Rule 链上哈希回传协调器。
 * Outgoing-transfer Travel Rule on-chain hash sync-back coordinator.
 *
 * 等待「Sumsub KYT 记录已知」和「链上交易已完成」两个条件都满足后，
 * Once both conditions — "Sumsub KYT record known" and "on-chain transaction completed" — are met,
 * 调用 travel-rule-service.js 的 updateTravelRuleHash() 把 txnHash 回传给 Sumsub。
 * this calls updateTravelRuleHash() in travel-rule-service.js to sync the txnHash back to Sumsub.
 *
 * 依赖均为叶子模块（tr-hash-sync-store.js、travel-rule-service.js），
 * All dependencies are leaf modules (tr-hash-sync-store.js, travel-rule-service.js),
 * 不产生循环引用；数据库/Sumsub 调用失败一律 console.warn 静默处理，
 * so no circular references arise; database/Sumsub call failures are always silently handled via console.warn,
 * 绝不影响 Fireblocks/Sumsub Webhook 主流程。
 * and must never affect the main Fireblocks/Sumsub webhook flow.
 */
const syncStore  = require('./tr-hash-sync-store');
const trService  = require('./travel-rule-service');
const fbTxnPersist = require('./fb-transaction-persistence-service');
const automationEventPersist = require('./automation-event-persistence-service');
const { resolvePendingEntry } = require('./pending-store-utils');
const sumsubClient = require('./sumsub-client');
const requestContext = require('./sumsub-request-context');

async function syncIfReady(entry) {
  if (!entry.kytTxnId || !entry.txnHash) return;

  try {
    if (entry.clientId) await sumsubClient.ensureDynamicCredential(entry.clientId, entry.env);
    await requestContext.runWithClientId(entry.clientId, () =>
      trService.updateTravelRuleHash(entry.kytTxnId, entry.txnHash, entry.env));
  } catch (e) {
    console.warn(`[TR Hash Sync] 回传失败 (fbTxnId=${entry.fbTxnId}, kytTxnId=${entry.kytTxnId}):`, e?.response?.data || e.message);
  } finally {
    syncStore.delete(entry.fbTxnId);
  }
}

/**
 * 出金 TR 提交成功后登记待同步条目。
 * Registers a pending-sync entry after an outgoing TR submission succeeds.
 * 分支1（直接提交）调用时 kytTxnId 已知；分支2（WebSDK）调用时传 null，
 * When called from Branch 1 (direct submission), kytTxnId is already known; when called from Branch 2 (WebSDK), null is passed,
 * 等 applicantKytTxnCreated Webhook 到达后再补上。
 * to be filled in later once the applicantKytTxnCreated webhook arrives.
 *
 * clientId 不是调用方显式传入的，而是从当前请求的 requestContext 里读取——注册这条待同步记录时
 * 必然正处于最初触发这次出金的那个请求（webhook/手动提交）的调用链里，届时 sumsub-client.js 早已
 * 用同一个 clientId 解析过凭证；等 applicantKytTxnCreated/交易完成 webhook 在另一个请求里到达时，
 * 再用这里存的 clientId 重新绑定，回传哈希用的是同一租户的凭证。
 * clientId isn't passed explicitly by callers — it's read from the current request's
 * requestContext: registering this pending-sync entry necessarily happens within the call chain of
 * whatever request (webhook/manual submission) originally triggered this outbound transfer, and
 * sumsub-client.js already resolved credentials using that same clientId at that point; when the
 * applicantKytTxnCreated/transaction-completed webhook later arrives in a different request, the
 * clientId stored here is used to re-bind context so the hash sync-back uses the same tenant's credential.
 */
function registerPendingSync({ fbTxnId, applicantId, env, kytTxnId = null }) {
  if (!fbTxnId) return;
  const clientId = requestContext.getCurrentClientId();
  syncStore.set(fbTxnId, { fbTxnId, applicantId, env, clientId, kytTxnId, txnHash: null });
}

/** Sumsub Webhook: applicantKytTxnCreated（分支2 场景下用来补全 kytTxnId） */
/** Sumsub webhook: applicantKytTxnCreated (used to fill in kytTxnId in the Branch 2 scenario) */
async function handleApplicantKytTxnCreatedWebhook(payload, envName) {
  const applicantId = payload.applicantId;
  const kytTxnId     = payload.kytTxnId;
  if (!applicantId || !kytTxnId) return;

  // 同一 applicantId 下可能有 ≥2 条并发待定记录（同一用户短时间内两笔出金都走分支2，或两笔入金
  // 都走 WebSDK 降级）——resolvePendingEntry 在这种情况下会用交易详情里回显的外部 txnId 精确匹配，
  // 而不是不做区分地拿第一条，避免绑错交易（见 pending-store-utils.js 头部注释）
  // The same applicantId can have 2+ concurrent pending entries (the same user with two outbound
  // transfers both hitting Branch 2, or two deposits both falling back to WebSDK) —
  // resolvePendingEntry disambiguates via the transaction detail's echoed external txnId in that
  // case, instead of blindly taking the first one, avoiding a mis-bound transaction (see the header
  // comment in pending-store-utils.js)
  const entry = await resolvePendingEntry(syncStore, applicantId, kytTxnId, trService.getKytTransaction, envName, 'TR Hash Sync');
  if (!entry) return; // 非本系统待同步的出金交易，或多条候选无法消歧，忽略 / not an outgoing transaction pending sync in this system, or ambiguous candidates that couldn't be resolved, ignore

  entry.kytTxnId = kytTxnId;
  console.log(`[TR Hash Sync] 已补全 kytTxnId (fbTxnId=${entry.fbTxnId}, kytTxnId=${kytTxnId})`);
  // 分支2 场景下持久化表在交易创建时还不知道 trTxnId（见 fireblocks-transaction-service.js 的
  // websdk_created 返回值），此刻是它第一次可知，顺带回填，供 unhosted-wallet-service.js 等
  // 后续按 kytTxnId 反查交易归属的场景使用
  // In the Branch 2 scenario the persistence row didn't know trTxnId at creation time (see the
  // websdk_created return value in fireblocks-transaction-service.js) — this is the first moment
  // it becomes known, so backfill it here too, for later scenarios like unhosted-wallet-service.js
  // that look up a transaction's owner by kytTxnId
  await fbTxnPersist.updateFreezeState(entry.fbTxnId, { trTxnId: kytTxnId });
  // 同样的道理，出金自动化监控事件（company-outbound-service.js 的 WebSDK 兜底路径登记时同样
  // 不知道 trTxnId）也需要在此刻补全，否则后续 applicantKytTxnApproved/Rejected 到达时
  // handleKytOutcome() 按 trTxnId 反查会永远落空，监控面板的结果状态永远卡在 pending
  // （对非本场景登记的 fbTxnId，这里是无操作的 no-op，安全）
  // Same reasoning applies to the outbound-automation monitoring event (registered without a known
  // trTxnId by company-outbound-service.js's WebSDK-fallback path) — it must be backfilled here
  // too, otherwise handleKytOutcome()'s later lookup by trTxnId when
  // applicantKytTxnApproved/Rejected arrives will never match, leaving the monitoring panel's
  // outcome stuck at pending forever (a no-op, safely, for any fbTxnId not registered by that scenario)
  await automationEventPersist.updateTrTxnIdByFbTxnId(entry.fbTxnId, kytTxnId);
  await syncIfReady(entry);
}

/** Fireblocks Webhook: transaction.status.updated（status=COMPLETED，附带链上 txHash） */
/** Fireblocks webhook: transaction.status.updated (status=COMPLETED, includes on-chain txHash) */
async function handleTransactionCompleted(fbTxnId, txnHash) {
  if (!fbTxnId || !txnHash) return;
  const entry = syncStore.get(fbTxnId);
  if (!entry) return; // 非出金 TR 交易，或早已同步完成，忽略 / not an outgoing TR transaction, or already synced, ignore

  entry.txnHash = txnHash;
  console.log(`[TR Hash Sync] 已收到链上哈希 (fbTxnId=${fbTxnId}, txnHash=${txnHash})`);
  await syncIfReady(entry);
}

module.exports = {
  registerPendingSync,
  handleApplicantKytTxnCreatedWebhook,
  handleTransactionCompleted,
};
