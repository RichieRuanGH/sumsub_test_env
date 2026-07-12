'use strict';
/**
 * Sumsub Webhook 事件日志单例（最近 50 条）。
 * Sumsub webhook event log singleton (last 50 entries).
 * 由 tr-routes.js 的 Webhook 接收端点写入，前端通过 GET /api/tr/webhook/recent 读取。
 * Written by the webhook receiving endpoint in tr-routes.js; read by the frontend via GET /api/tr/webhook/recent.
 */
const createEventLogStore = require('./event-log-store');

module.exports = createEventLogStore(50);
