'use strict';
/**
 * Fireblocks Webhook payload 解析。
 * Fireblocks webhook payload parsing.
 *
 * 2026-08-26 移除了原来这里的 RSA-SHA512 "verifyFireblocksSignature()"——排查一次入站
 * webhook 一直被拒绝的问题时确认：那套验证用的公钥其实是 Fireblocks **Co-Signer Callback
 * Handler** 的验证公钥（另一个完全独立的 Fireblocks 功能，交易签名审批回调用的），从来就不是
 * 给 Workspace Webhook（也就是本文件处理的这些 transaction.created/vault_account.asset.added
 * 之类的事件）设计的——Fireblocks 的 Workspace Webhook 请求头里根本不带任何签名，这一路验证
 * 从项目一开始就在等一个永远不会出现的签名头。实测过：本地这次会话收到的每一条真实 Fireblocks
 * webhook，`signature` 字段全部是 absent，从来没有真正验证过一次。
 * 替代方案见 fireblocks-routes.js 的 webhook 处理器：改用 payload 里的 webhookId 字段
 * （下面新增解析出来）跟 Workspace 管理里登记的值比对——webhookId 经用户实测确认对同一个
 * Fireblocks 配置的 webhook 订阅永远是同一个值，功能上类似共享密钥，虽然不是真正的密码学签名，
 * 但至少是跟"这个 workspace 配置的这一条 webhook 订阅"强绑定的一个值，比完全不验证要好。
 *
 * 2026-08-26: removed the RSA-SHA512 "verifyFireblocksSignature()" that used to live here — while
 * debugging a persistently-rejected inbound webhook, confirmed the public key it checked against
 * was actually the verification key for Fireblocks' **Co-Signer Callback Handler** (an entirely
 * separate Fireblocks feature, used for transaction-signing approval callbacks) — never the right
 * key for Workspace Webhooks (the transaction.created/vault_account.asset.added-style events this
 * file handles). Fireblocks Workspace Webhooks carry no signature header at all; this check had
 * been waiting on a header that would never arrive since the project's inception. Confirmed in
 * practice: every real Fireblocks webhook received locally this session had `signature` absent —
 * genuine verification never once actually ran.
 * Replacement lives in fireblocks-routes.js's webhook handler: compares the payload's webhookId
 * field (parsed below) against the value registered for that workspace in Workspace management —
 * user-verified to stay constant for a given Fireblocks webhook subscription. Functionally more
 * like a shared secret than a cryptographic signature, but it's at least tied to "this workspace's
 * configured webhook subscription," an improvement over no check at all.
 */

// 公共工具：解析 webhook payload，提取事件类型 + data + resourceId
// Common utility: parse webhook payload, extract event type + data + resourceId
function parseWebhookPayload(rawBody) {
  let payload;
  if (Buffer.isBuffer(rawBody))             payload = JSON.parse(rawBody.toString());
  else if (typeof rawBody === 'string')     payload = JSON.parse(rawBody);
  else if (rawBody && typeof rawBody === 'object') payload = rawBody;
  else throw new Error('Empty or unreadable webhook body');

  // 支持新格式（eventType）和旧格式（type）
  // Supports the new format (eventType) and old format (type)
  const eventType = payload.eventType || payload.type || '';
  const isCreate  = eventType === 'transaction.created'
                 || eventType === 'TRANSACTION_CREATED';
  const data       = payload.data || {};
  const resourceId = payload.resourceId || null;
  // 多 workspace 场景下用于选择对应的 Fireblocks API Key/私钥（见 config.js 的 fireblocks.workspaces）
  // Used in multi-workspace setups to select the matching Fireblocks API Key/private key (see fireblocks.workspaces in config.js)
  const workspaceId = payload.workspaceId || null;
  // 这个 Fireblocks Workspace 配置的 webhook 订阅本身的固定 ID（不是 payload.id——那个是"这一次
  // 事件"的唯一ID，每次都不同；webhookId 才是"这条 webhook 订阅"的ID，同一个订阅下永远不变，
  // 见本文件头部注释——现在用它做验证，见 fireblocks-routes.js 的 webhook 处理器
  // The fixed ID of this Fireblocks Workspace's configured webhook subscription itself — not
  // payload.id (that's the unique ID of *this one event*, different every time); webhookId is the
  // ID of *the subscription*, constant for a given subscription — see this file's header comment,
  // now used for verification in fireblocks-routes.js's webhook handler
  const webhookId = payload.webhookId || null;

  // 交易状态更新事件，且已进入链上确认完成状态（此时 data.txHash 才会真正出现）
  // Transaction status update event that has reached on-chain confirmed/completed status (only then does data.txHash actually appear)
  const isStatusUpdate = eventType === 'transaction.status.updated'
                      || eventType === 'TRANSACTION_STATUS_UPDATED';
  const isCompleted     = isStatusUpdate && data.status === 'COMPLETED';

  // Vault 账户新增资产事件（如首次收到某币种时 Fireblocks 自动挂载该资产）。
  // payload.data 形如 { accountId, accountName, assetId }，不含链/网络信息，需另调
  // GET /v1/assets/{assetId} 补充（见 fireblocks-client.js 的 getAssetDetails()）。
  // Vault-account new-asset event (e.g. Fireblocks auto-attaches an asset the first time a given
  // currency is received). payload.data looks like { accountId, accountName, assetId } — no
  // chain/network info, filled in separately via GET /v1/assets/{assetId}
  // (see getAssetDetails() in fireblocks-client.js).
  const isVaultAssetAdded = eventType === 'vault_account.asset.added';

  // 白名单钱包（External/Internal）新增资产事件——两者共用同一个 WalletAssetWebhook 结构
  // { assetId, walletId, walletName, address, tag, activationTime }，区别只在 eventType。与
  // vault_account.asset.added 不同的是，这个事件本身就带 address/tag，不需要再额外调用
  // Fireblocks 地址查询接口；仍然只带 assetId、不含链信息，同样需要 GET /v1/assets/{assetId} 补充。
  // Whitelisted-wallet (External/Internal) new-asset events — both share the same
  // WalletAssetWebhook shape { assetId, walletId, walletName, address, tag, activationTime },
  // differing only in eventType. Unlike vault_account.asset.added, this event already carries
  // address/tag, so no extra Fireblocks address-lookup call is needed; it still only carries
  // assetId with no chain info, so GET /v1/assets/{assetId} is still needed to fill that in.
  const isWalletAssetAdded = eventType === 'internal_wallet.asset.added'
                          || eventType === 'external_wallet.asset.added';

  // 白名单钱包（External/Internal）移除资产事件——载荷结构与 asset.added 相同（含 address），
  // 区别是 address 是被移除的那个地址，且没有 tag 字段（2026-10-12 实测 external_wallet.asset.removed）。
  // Whitelisted-wallet (External/Internal) asset-removed events — same payload shape as
  // asset.added (including address), where address is the one being removed, and there's no tag
  // field (observed on a real external_wallet.asset.removed, 2026-10-12).
  const isWalletAssetRemoved = eventType === 'internal_wallet.asset.removed'
                            || eventType === 'external_wallet.asset.removed';

  return { payload, eventType, isCreate, isCompleted, isVaultAssetAdded, isWalletAssetAdded, isWalletAssetRemoved, data, resourceId, workspaceId, webhookId };
}

module.exports = {
  parseWebhookPayload,
};
