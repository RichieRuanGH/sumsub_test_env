'use strict';
/**
 * `internal_wallet.asset.added` / `external_wallet.asset.added` webhook 处理结果日志（最近 50 条）。
 * 由 fireblocks-routes.js 在处理完每一条该事件后写入；前端/运营可通过
 * GET /api/fireblocks/whitelist-wallet-events 查看——重点关注 action='skipped' 且
 * reason='multiple_clients_for_workspace' 的条目，代表需要人工去"📋 已录入的对手方"列表
 * 手动关联本公司客户（见 fireblocks-whitelist-address-service.js 的
 * handleWalletAssetAddedWebhook() 头部注释）。与 fb-vault-asset-log.js（vault_account.asset.added
 * 专用）平行的独立日志，两类事件的处理结果不混在一起。
 *
 * Log of `internal_wallet.asset.added` / `external_wallet.asset.added` webhook processing results
 * (last 50 entries). Written by fireblocks-routes.js after handling each such event; frontend/ops
 * can inspect it via GET /api/fireblocks/whitelist-wallet-events — entries with action='skipped'
 * and reason='multiple_clients_for_workspace' are the ones that need an operator to manually link a
 * company client in the "Entered Counterparties" list (see the header comment on
 * handleWalletAssetAddedWebhook() in fireblocks-whitelist-address-service.js). A separate log
 * parallel to fb-vault-asset-log.js (dedicated to vault_account.asset.added), keeping the two event
 * types' results from mixing together.
 */
const createEventLogStore = require('./event-log-store');

module.exports = createEventLogStore(50);
