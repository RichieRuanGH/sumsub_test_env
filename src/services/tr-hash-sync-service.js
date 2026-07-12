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
const { findPendingByApplicantId } = require('./pending-store-utils');

async function syncIfReady(entry) {
  if (!entry.kytTxnId || !entry.txnHash) return;

  try {
    await trService.updateTravelRuleHash(entry.kytTxnId, entry.txnHash, entry.env);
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
 */
function registerPendingSync({ fbTxnId, applicantId, env, kytTxnId = null }) {
  if (!fbTxnId) return;
  syncStore.set(fbTxnId, { fbTxnId, applicantId, env, kytTxnId, txnHash: null });
}

/** Sumsub Webhook: applicantKytTxnCreated（分支2 场景下用来补全 kytTxnId） */
/** Sumsub webhook: applicantKytTxnCreated (used to fill in kytTxnId in the Branch 2 scenario) */
async function handleApplicantKytTxnCreatedWebhook(payload) {
  const applicantId = payload.applicantId;
  const kytTxnId     = payload.kytTxnId;
  if (!applicantId || !kytTxnId) return;

  const entry = findPendingByApplicantId(syncStore, applicantId);
  if (!entry) return; // 非本系统待同步的出金交易，忽略 / not an outgoing transaction pending sync in this system, ignore

  entry.kytTxnId = kytTxnId;
  console.log(`[TR Hash Sync] 已补全 kytTxnId (fbTxnId=${entry.fbTxnId}, kytTxnId=${kytTxnId})`);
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
