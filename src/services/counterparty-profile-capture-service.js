'use strict';
/**
 * 出金受益人档案捕获协调器。
 * Outbound counterparty (beneficiary) profile capture coordinator.
 *
 * 分支2（WebSDK）提交后登记待捕获条目，等 Sumsub 依次推送
 * After Branch 2 (WebSDK) submission, registers a pending capture entry, then waits for Sumsub to push, in order,
 * applicantKytTxnCreated（补全 kytTxnId）→ applicantKytTxnApproved（审核通过，
 * applicantKytTxnCreated (to fill in kytTxnId) → applicantKytTxnApproved (approved,
 * 此时去 GET 完整 KYT 记录，提取受益人身份 + 对方 VASP internalId 并持久化）。
 * at which point it GETs the full KYT record, extracts the counterparty identity + counterparty VASP internalId, and persists them).
 *
 * 模式与 tr-hash-sync-service.js 完全一致；与同一事件里已有的
 * The pattern is identical to tr-hash-sync-service.js; it runs alongside the existing
 * freeze-coordinator-service.js / tr-hash-sync-service.js 处理并列执行，互不干扰。
 * freeze-coordinator-service.js / tr-hash-sync-service.js handling for the same event, without interfering with each other.
 *
 * 2026-08-13：待捕获登记表从纯内存 Map（counterparty-profile-capture-store.js）改为落库持久化
 * （counterparty-profile-capture-persistence-service.js → travel_rule_counterparty_capture_pending 表），
 * 解决了"服务重启窗口期内到达的 applicantKytTxnCreated/applicantKytTxnApproved webhook 会丢失登记
 * 记录、导致受益人档案永远捕获不了"的已知问题——与 tr-hash-sync-service.js 2026-08-08 修复的是
 * 同一类问题，做法完全对称。对外的三个函数名/签名保持不变（registerPendingCapture 从同步改为
 * 异步，调用方本来就在 try/catch 里调用，两处调用点已同步加上 await，其余行为不变），调用方
 * （fireblocks-transaction-service.js、company-outbound-service.js、tr-routes.js）不需要跟着改
 * 除了补一个 await。
 * 2026-08-13: the pending-capture registration table moved from a plain in-memory Map
 * (counterparty-profile-capture-store.js) to DB persistence
 * (counterparty-profile-capture-persistence-service.js -> the
 * travel_rule_counterparty_capture_pending table), fixing the known issue where an
 * applicantKytTxnCreated/applicantKytTxnApproved webhook arriving during a service-restart window
 * would lose its pending entry, permanently preventing the counterparty profile from ever being
 * captured — the same class of problem tr-hash-sync-service.js fixed on 2026-08-08, handled the same
 * way. The three exported function names/signatures are essentially unchanged
 * (registerPendingCapture went from sync to async; callers already invoked it inside a try/catch, and
 * both call sites have been updated with an await), so callers (fireblocks-transaction-service.js,
 * company-outbound-service.js, tr-routes.js) need no changes beyond adding that await.
 */
const capturePersist  = require('./counterparty-profile-capture-persistence-service');
const directoryService = require('./counterparty-directory-service');
const trService       = require('./travel-rule-service');
const sumsubClient    = require('./sumsub-client');
const requestContext  = require('./sumsub-request-context');
const { resolvePendingEntry } = require('./pending-store-utils');

/**
 * 出金分支2提交后登记待捕获条目。clientId 同 tr-hash-sync-service.js 的约定，从当前请求的
 * requestContext 里读取，不由调用方显式传入（见该文件 registerPendingSync 上的详细注释）。
 * Registers a pending capture entry after outbound Branch 2 submission. clientId follows the same
 * convention as tr-hash-sync-service.js — read from the current request's requestContext rather
 * than passed explicitly by the caller (see the detailed comment on registerPendingSync there).
 */
async function registerPendingCapture({ fbTxnId, applicantId, senderWallet, counterpartyWallet, currencyCode, cryptoChain, env }) {
  if (!fbTxnId) return;
  const clientId = requestContext.getCurrentClientId();
  await capturePersist.upsert({ fbTxnId, applicantId, senderWallet, counterpartyWallet, currencyCode, cryptoChain, env, clientId });
}

/** Sumsub Webhook: applicantKytTxnCreated（用来补全 kytTxnId） */
/** Sumsub Webhook: applicantKytTxnCreated (used to fill in kytTxnId) */
async function handleApplicantKytTxnCreatedWebhook(payload, envName) {
  const kytTxnId = payload.kytTxnId;
  if (!kytTxnId) return;

  // 定位优先按 payload.kytDataTxnId 直查主键（我方提交时植入的 txnId 回显），回退才按 applicantId
  // 收集候选消歧——后者存在真实歧义：同一 applicantId 下若同时有 ≥2 笔出金都命中分支2（无受益人
  // 档案，走 WebSDK），按 applicantId 取错条目会导致后面 approved 时把另一笔的受益人身份误存成
  // 这笔的档案（污染 counterparty-profile 目录）。详见 pending-store-utils.js 的 resolvePendingEntry()。
  // Locates primarily by direct primary-key lookup on payload.kytDataTxnId (the echo of the txnId we
  // planted at submission time), falling back to applicantId candidate-gathering + disambiguation.
  // The fallback carries real ambiguity: if the same applicantId has 2+ outbound transfers
  // concurrently hitting Branch 2 (no known beneficiary profile, WebSDK), picking the wrong entry by
  // applicantId would later save the wrong transaction's beneficiary identity into this one's
  // profile (poisoning the counterparty-profile directory). See resolvePendingEntry() in
  // pending-store-utils.js.
  const entry = await resolvePendingEntry({
    payload, kytTxnId, envName,
    getByFbTxnId  : (fbTxnId) => capturePersist.getPendingByFbTxnId(fbTxnId),
    findCandidates: (applicantId) => capturePersist.findPendingCandidatesByApplicantId(applicantId),
    getKytTransaction: trService.getKytTransaction,
    logLabel: 'Counterparty Capture',
  });
  if (!entry) return; // 非本系统待捕获的出金交易，或多条候选无法消歧，忽略 / not an outbound transaction pending capture in this system, or ambiguous candidates that couldn't be resolved, ignore

  await capturePersist.updateKytTxnId(entry.fb_txn_id, kytTxnId);
  console.log(`[Counterparty Capture] 已补全 kytTxnId (fbTxnId=${entry.fb_txn_id}, kytTxnId=${kytTxnId})`);
}

/** Sumsub Webhook: applicantKytTxnApproved（审核通过 → 拉取完整记录并持久化受益人档案） */
/** Sumsub Webhook: applicantKytTxnApproved (approved → fetch the full record and persist the counterparty profile) */
async function handleApplicantKytTxnApprovedWebhook(payload) {
  const kytTxnId = payload.kytTxnId;
  if (!kytTxnId) return;

  const entry = await capturePersist.findByKytTxnId(kytTxnId);
  if (!entry) return; // 非本系统待捕获的出金交易（例如入金/其他 TR 记录），忽略 / not an outbound transaction pending capture in this system (e.g. inbound / other TR records), ignore

  try {
    if (entry.client_id) await sumsubClient.ensureDynamicCredential(entry.client_id, entry.env);
    // 之前这里直接拼 GET /resources/kyt/txns/{id}（不带 /one）+ 读 record.counterparty（扁平路径），
    // 与项目里统一使用的 trService.getKytTransaction()（带 /one，嵌套 data.counterparty，见
    // sendTrCompletionEmail() 同一份读法）端点和字段路径都对不上，导致 record.counterparty 永远是
    // undefined——查过日志，3 次触发全部命中"没有 counterparty 字段"分支，这套受益人档案自动学习
    // 机制实际上从未真正写入过一条 sumsub_verified 记录。改用同一个 getKytTransaction()，字段改读
    // record.data.counterparty。
    // This used to build a raw GET /resources/kyt/txns/{id} call (no /one) and read the flat
    // record.counterparty — mismatched against both the endpoint and field path used everywhere else
    // in the project via trService.getKytTransaction() (which uses /one and reads the nested
    // record.data.counterparty, see the same read pattern in sendTrCompletionEmail()), so
    // record.counterparty was always undefined. Confirmed in the logs: all 3 real triggers hit the
    // "no counterparty field" branch — this beneficiary-profile auto-capture had never actually
    // written a single sumsub_verified record. Switched to the same getKytTransaction() helper,
    // reading record.data.counterparty instead.
    const record = await requestContext.runWithClientId(entry.client_id, () =>
      trService.getKytTransaction(kytTxnId, entry.env));
    const counterparty = record?.data?.counterparty;
    if (!counterparty) {
      console.warn(`[Counterparty Capture] KYT 记录中没有 counterparty 字段 (kytTxnId=${kytTxnId})，跳过保存`);
      return;
    }

    await directoryService.upsertVerifiedEntry({
      applicantId         : entry.applicant_id,
      senderWalletAddress : entry.sender_wallet_address,
      walletAddress       : entry.counterparty_wallet_address,
      counterpartyType    : counterparty.type || 'individual',
      // Sumsub 返回的 KYT 记录里公司名字段是 fullName（官方字段名），不是 companyName——之前这里
      // 读错字段名，导致捕获的公司类型受益人档案里公司名一直是 undefined，见 submitTravelRuleAutomated()
      // 同一次修正里的说明
      // Sumsub's KYT record response uses fullName (the official field name) for the company name,
      // not companyName — this used to read the wrong field, so captured company-type counterparty
      // profiles always ended up with an undefined company name; see the note alongside this same
      // fix in submitTravelRuleAutomated()
      counterpartyInfo    : counterparty.type === 'company'
        ? { fullName: counterparty.fullName }
        : { firstName: counterparty.firstName, lastName: counterparty.lastName },
      vaspInternalId: counterparty.institutionInfo?.internalId || null,
      currencyCode: entry.currency_code,
      cryptoChain : entry.crypto_chain,
      env         : entry.env,
    });
  } catch (e) {
    console.warn(`[Counterparty Capture] 获取 KYT 记录失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  } finally {
    await capturePersist.remove(entry.fb_txn_id);
  }
}

module.exports = {
  registerPendingCapture,
  handleApplicantKytTxnCreatedWebhook,
  handleApplicantKytTxnApprovedWebhook,
};
