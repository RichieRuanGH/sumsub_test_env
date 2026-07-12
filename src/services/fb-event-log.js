'use strict';
/**
 * Fireblocks 事件日志单例（最近 20 条，真实 + 模拟）。
 * Fireblocks event log singleton (last 20 entries, real + simulated).
 * 由 fireblocks-routes.js 写入新事件，freeze-coordinator-service.js 在
 * Written by fireblocks-routes.js for new events; freeze-coordinator-service.js writes back
 * TR 状态变更时回写冻结/解冻字段，前端通过 GET /api/fireblocks/webhook/recent 读取。
 * freeze/unfreeze fields when TR status changes; read by the frontend via GET /api/fireblocks/webhook/recent.
 */
const createEventLogStore = require('./event-log-store');

module.exports = createEventLogStore(20);
