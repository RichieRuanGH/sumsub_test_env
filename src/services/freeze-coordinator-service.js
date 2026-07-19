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

// 将冻结/解冻状态回写到对应的 Fireblocks 事件日志条目，供前端事件面板展示
// Write the freeze/unfreeze status back to the corresponding Fireblocks event log entry, for the frontend event panel to display
function syncFbEventLog(fbTxnId, updates) {
  const event = fbEventLog.find((e) => e.txnInfo?.txnId === fbTxnId);
  if (event) Object.assign(event, updates);
}

const { service } = FreezeCoordinationModule.forRoot({
  fireblocks: fbClient.isConfigured() ? fbClient.getService() : null,
  store: freezeStore,
  onStatusSync: syncFbEventLog,
});

async function handleTrStatusChange(payload) {
  return service.handleTrStatusChange(payload);
}

module.exports = {
  handleTrStatusChange,
};
