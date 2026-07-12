'use strict';
/**
 * 出金 Travel Rule 链上哈希回传映射表（进程内存存储）。
 * Outgoing-transfer Travel Rule on-chain hash sync-back map (in-process in-memory store).
 *
 * 用于在两个异步条件都满足后，把区块链交易哈希回传给 Sumsub：
 * Used to sync the blockchain transaction hash back to Sumsub once both async conditions are met:
 *   1. Sumsub 侧 KYT/TR 记录已生成，拿到其 kytTxnId
 *   1. The Sumsub-side KYT/TR record has been generated and its kytTxnId obtained
 *      - 分支1（全自动直接提交）：submitTravelRuleAutomated() 调用成功后立即已知
 *      - Branch 1 (fully automated direct submission): known immediately after submitTravelRuleAutomated() succeeds
 *      - 分支2（WebSDK）：要等 Sumsub 推送 applicantKytTxnCreated Webhook 才知道
 *      - Branch 2 (WebSDK): only known after Sumsub pushes the applicantKytTxnCreated webhook
 *   2. Fireblocks 侧交易链上确认完成，拿到 txnHash
 *   2. The Fireblocks-side transaction has been confirmed on-chain and txnHash obtained
 *      - 要等 Fireblocks 推送 transaction.status.updated（status=COMPLETED）Webhook
 *      - only known after Fireblocks pushes the transaction.status.updated (status=COMPLETED) webhook
 *
 * key: Fireblocks 交易 ID（fbTxnId，即 txnInfo.txnId）
 * key: Fireblocks transaction ID (fbTxnId, i.e. txnInfo.txnId)
 * value: { fbTxnId, applicantId, env, kytTxnId: string|null, txnHash: string|null }
 *
 * 两个字段都不为 null 时，由 tr-hash-sync-service.js 调用 Sumsub PATCH 接口后清除该条目。
 * When both fields are non-null, tr-hash-sync-service.js calls the Sumsub PATCH endpoint and then clears this entry.
 *
 * 已知限制：与 freeze-store.js 一样是纯内存 Map，服务重启即丢失——如果交易在重启前后
 * Known limitation: like freeze-store.js, this is a plain in-memory Map lost on service restart — if a transaction
 * 跨越了这段窗口，回传会漏掉，需要人工通过 /api/tr/proxy 手动 PATCH 补齐。
 * spans that restart window, the sync-back will be missed and must be manually patched via /api/tr/proxy.
 */
const store = new Map();
module.exports = store;
