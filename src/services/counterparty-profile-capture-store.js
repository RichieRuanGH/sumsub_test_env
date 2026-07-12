'use strict';
/**
 * 出金受益人档案「待捕获」映射表（进程内存存储）。
 * Outgoing-transfer counterparty/beneficiary profile "pending capture" map (in-process in-memory store).
 *
 * 分支2（WebSDK）提交出金 TR 后，登记一条待捕获条目，等两个异步条件都满足：
 * After Branch 2 (WebSDK) submits an outgoing TR, a pending-capture entry is registered, waiting for two async conditions to both be met:
 *   1. Sumsub 侧 KYT 记录已生成，拿到其 kytTxnId（要等 applicantKytTxnCreated Webhook）
 *   1. The Sumsub-side KYT record has been generated and its kytTxnId obtained (waiting for the applicantKytTxnCreated webhook)
 *   2. 该记录审核通过（要等 applicantKytTxnApproved Webhook），此时才去 GET 完整记录，
 *   2. That record has been approved (waiting for the applicantKytTxnApproved webhook); only then is the full record fetched via GET,
 *      提取受益人身份 + 对方 VASP internalId，写入 travel_rule_counterparty_profiles
 *      extracting the beneficiary identity + counterparty VASP internalId, written to travel_rule_counterparty_profiles
 *
 * key: Fireblocks 交易 ID（fbTxnId）
 * key: Fireblocks transaction ID (fbTxnId)
 * value: { fbTxnId, applicantId, senderWallet, counterpartyWallet, currencyCode, cryptoChain, env, kytTxnId: string|null }
 *
 * 模式与 tr-hash-sync-store.js 完全一致；同样是纯内存 Map，服务重启即丢失——
 * The pattern is identical to tr-hash-sync-store.js; also a plain in-memory Map, lost on service restart —
 * 如果 SDK 完成流程跨越了重启窗口，这一次不会自动生成档案，下次出金仍会走 WebSDK。
 * if the SDK completion flow spans the restart window, the profile won't be auto-generated this time; the next outgoing transfer will still go through WebSDK.
 */
const store = new Map();
module.exports = store;
