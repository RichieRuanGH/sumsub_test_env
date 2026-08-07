'use strict';
/**
 * `vault_account.asset.added` webhook 处理结果日志（最近 50 条）。
 * 由 fireblocks-routes.js 在处理完每一条该事件后写入；前端/运营可通过
 * GET /api/fireblocks/vault-asset-events 查看——重点关注 action='skipped' 且
 * reason='multiple_clients_for_workspace' 的条目，代表需要人工去"🔗 Vault/Payment 绑定"
 * 面板手动判断这笔新资产该归属哪个客户（见 company-client-service.js 的
 * handleVaultAssetAddedWebhook() 头部注释）。
 *
 * Log of `vault_account.asset.added` webhook processing results (last 50 entries). Written by
 * fireblocks-routes.js after handling each such event; frontend/ops can inspect it via
 * GET /api/fireblocks/vault-asset-events — entries with action='skipped' and
 * reason='multiple_clients_for_workspace' are the ones that need an operator to manually decide,
 * in the "Vault/Payment Binding" panel, which client the new asset belongs to (see the header
 * comment on handleVaultAssetAddedWebhook() in company-client-service.js).
 */
const createEventLogStore = require('./event-log-store');

module.exports = createEventLogStore(50);
