'use strict';
/**
 * 未配置凭证的 Fireblocks Workspace 告警日志（最近 20 条）。
 * Alert log for Fireblocks webhooks carrying an unconfigured workspaceId (last 20 entries).
 * 由 fireblocks-routes.js 在收到 webhook/mock 事件、发现 workspaceId 未登记时写入；
 * 前端 travel-rule.js 通过 GET /api/fireblocks/workspaces/alerts 轮询展示。
 * Written by fireblocks-routes.js when an incoming webhook/mock event carries an unregistered
 * workspaceId; read by the frontend travel-rule.js via GET /api/fireblocks/workspaces/alerts.
 */
const createEventLogStore = require('./event-log-store');

module.exports = createEventLogStore(20);
