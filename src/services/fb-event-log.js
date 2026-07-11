'use strict';
/**
 * Fireblocks 事件日志单例（最近 20 条，真实 + 模拟）。
 * 由 fireblocks-routes.js 写入新事件，freeze-coordinator-service.js 在
 * TR 状态变更时回写冻结/解冻字段，前端通过 GET /api/fireblocks/webhook/recent 读取。
 */
const createEventLogStore = require('./event-log-store');

module.exports = createEventLogStore(20);
