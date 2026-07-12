'use strict';
/**
 * 「待定关联表」通用查找工具。
 * Generic lookup utility for "pending" association tables.
 *
 * tr-hash-sync-service.js 和 counterparty-profile-capture-service.js 都需要在收到
 * Both tr-hash-sync-service.js and counterparty-profile-capture-service.js need, upon receiving
 * applicantKytTxnCreated Webhook 时，按 applicantId 找到本系统登记过、但 kytTxnId
 * an applicantKytTxnCreated webhook, to find by applicantId a pending entry registered by this system whose kytTxnId
 * 尚未补全的那条待定条目——这段查找逻辑完全一致，抽出来避免重复。
 * is not yet filled in — this lookup logic is identical in both, so it's extracted here to avoid duplication.
 */
function findPendingByApplicantId(store, applicantId) {
  return [...store.values()].find(e => e.applicantId === applicantId && !e.kytTxnId);
}

module.exports = { findPendingByApplicantId };
