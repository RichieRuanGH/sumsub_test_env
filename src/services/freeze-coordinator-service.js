'use strict';
/**
 * Travel Rule 状态变更 → Fireblocks 冻结/解冻联动。
 * Travel Rule status change → Fireblocks freeze/unfreeze coordination.
 *
 * 依赖关系是单向的（freeze-store / fireblocks-client / fb-event-log 都是叶子模块），
 * The dependency direction is one-way (freeze-store / fireblocks-client / fb-event-log are all leaf modules),
 * 不再需要旧版 tr.js 里对 fireblocks.js 的懒加载 require 循环引用 hack。
 * so the old lazy-require circular-dependency hack for fireblocks.js in the legacy tr.js is no longer needed.
 */
const freezeStore = require('./freeze-store');
const fbClient     = require('./fireblocks-client');
const fbEventLog   = require('./fb-event-log');

// 将冻结/解冻状态回写到对应的 Fireblocks 事件日志条目，供前端事件面板展示
// Write the freeze/unfreeze status back to the corresponding Fireblocks event log entry, for the frontend event panel to display
function syncFbEventLog(fbTxnId, updates) {
  const event = fbEventLog.find(e => e.txnInfo?.txnId === fbTxnId);
  if (event) Object.assign(event, updates);
}

// TR 状态变更处理（approved → 解冻；rejected → 保持冻结，标记）
// TR status change handler (approved → unfreeze; rejected → keep frozen, flag it)
async function handleTrStatusChange(payload) {
  const kytTxnId    = payload.kytTxnId    || null;
  const applicantId = payload.applicantId  || null;
  const approved    = payload.type === 'applicantKytTxnApproved';
  const label       = approved ? '✅ 批准' : '❌ 拒绝';

  // 按 TR txnId 查找冻结记录，找不到再按 applicantId 查找
  // Look up the freeze record by TR txnId, falling back to applicantId if not found
  const entry = (kytTxnId && freezeStore.get(kytTxnId))
             || (applicantId && freezeStore.get(`app:${applicantId}`))
             || null;

  if (!entry) {
    console.log(`[TR Webhook] TR ${label} (kytTxnId=${kytTxnId}) 无对应冻结记录，无需操作`);
    return;
  }

  if (!entry.frozen) {
    console.log(`[TR Webhook] TR ${label} (fbTxnId=${entry.fbTxnId}) 已不在冻结状态，跳过`);
    return;
  }

  if (approved) {
    // ── TR 合规通过 → 解冻 Fireblocks 入金交易 ───────────
    // ── TR compliance passed → unfreeze the Fireblocks incoming transaction ───────────
    if (!fbClient.isConfigured()) {
      console.warn('[TR Webhook] Fireblocks API 未配置，无法自动解冻，请手动处理');
      return;
    }
    try {
      await fbClient.unfreezeTransaction(entry.fbTxnId);
      entry.frozen      = false;
      entry.unfrozenAt  = new Date().toISOString();
      syncFbEventLog(entry.fbTxnId, { frozen: false, unfrozenAt: entry.unfrozenAt });
      console.log(`[TR Webhook] 入金交易已解冻 fbTxnId=${entry.fbTxnId} (kytTxnId=${kytTxnId})`);
    } catch (e) {
      console.error('[TR Webhook] 解冻失败:', e?.response?.data || e.message);
    }
  } else {
    // ── TR 拒绝/不匹配 → 保持冻结，标记需人工处理 ────────
    // ── TR rejected/mismatched → keep frozen, flag for manual handling ────────
    entry.trRejectedAt = new Date().toISOString();
    syncFbEventLog(entry.fbTxnId, { trRejected: true, trRejectedAt: entry.trRejectedAt });
    console.warn(`[TR Webhook] TR 已拒绝 (fbTxnId=${entry.fbTxnId})，交易保持冻结，请人工处理`);
  }
}

module.exports = {
  handleTrStatusChange,
};
