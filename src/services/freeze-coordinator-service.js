'use strict';
/**
 * Travel Rule 状态变更 → Fireblocks 冻结/解冻联动。
 * Travel Rule status change → Fireblocks freeze/unfreeze coordination.
 *
 * 实际的冻结/解冻决策逻辑已抽取到 modules/src/freeze-coordination（可独立发布为 npm 包，
 * 存储/事件日志通过依赖注入，不内置任何具体实现）。本文件把项目自己的 freeze-store.js
 * （进程内 Map）和 fb-event-log.js（前端事件面板）接入该模块。
 * The actual freeze/unfreeze decision logic now lives in modules/src/freeze-coordination
 * (publishable as a standalone npm package; storage/event-log are injected dependencies with no
 * built-in implementation). This file wires this project's own freeze-store.js (in-process Map)
 * and fb-event-log.js (frontend event panel) into that module.
 */
const { FreezeCoordinationModule } = require('../../modules');
const fbClient = require('./fireblocks-client');
const freezeStore = require('./freeze-store');
const fbEventLog = require('./fb-event-log');
const fbTxnPersist = require('./fb-transaction-persistence-service');
const inboundFreezePersist = require('./inbound-freeze-persistence-service');

// 将冻结/解冻状态回写到对应的 Fireblocks 事件日志条目，供前端事件面板展示；
// 同时（best-effort，不 await）同步到数据库，让持久化的交易记录反映最新冻结状态。
// 除了 fb-transaction-persistence-service（每笔交易的完整历史快照）之外，还要同步一份到
// inbound-freeze-persistence-service（当前活跃冻结工作队列）——后者是 freeze-store.js 内存 Map
// 的持久化影子，供应用重启后重新加载，见 src/index.js 的启动流程。
// Write the freeze/unfreeze status back to the corresponding Fireblocks event log entry, for the
// frontend event panel to display; also (best-effort, not awaited) sync it to the database so the
// persisted transaction record reflects the latest freeze state. Besides
// fb-transaction-persistence-service (the full historical snapshot per transaction), also mirror
// it to inbound-freeze-persistence-service (the active freeze work queue) — the latter is the
// persistent shadow of freeze-store.js's in-memory Map, reloaded on app startup, see the startup
// flow in src/index.js.
function syncFbEventLog(fbTxnId, updates) {
  const event = fbEventLog.find((e) => e.txnInfo?.txnId === fbTxnId);
  if (event) Object.assign(event, updates);
  fbTxnPersist.updateFreezeState(fbTxnId, updates);

  if (updates.frozen === false)   inboundFreezePersist.markUnfrozen(fbTxnId);
  if (updates.trOnHold)           inboundFreezePersist.markOnHold(fbTxnId);
  if (updates.trRejected)         inboundFreezePersist.markRejected(fbTxnId);
}

// 按冻结记录里保存的 workspaceId 动态解析对应 Fireblocks 客户端（多 workspace 支持）；
// workspaceId 为空时 fbClient.getService(undefined) 回退到默认单 workspace 凭证。
// Dynamically resolves the matching Fireblocks client by the workspaceId saved on the freeze
// record (multi-workspace support); when workspaceId is empty, fbClient.getService(undefined)
// falls back to the default single-workspace credentials.
const { service } = FreezeCoordinationModule.forRoot({
  resolveFireblocks: (workspaceId) => (fbClient.isConfigured(workspaceId) ? fbClient.getService(workspaceId) : null),
  store: freezeStore,
  onStatusSync: syncFbEventLog,
});

async function handleTrStatusChange(payload) {
  return service.handleTrStatusChange(payload);
}

module.exports = {
  handleTrStatusChange,
};
