'use strict';
/**
 * 出金 Travel Rule「完成通知」邮件协调器——链上哈希成功回传/补录给 Sumsub 后，
 * 给 Level 配置页里配置的 completionNotifyEmail 发一封含完整交易信息的通知邮件。
 * 两处触发入口：
 *   1. tr-hash-sync-service.js 的 syncIfReady()——自动出金/自动入金共用的自动回传成功之后
 *   2. tr-routes.js 的 PATCH /txns/:txnId/hash——手动出金（及任意 TR 记录）人工补录哈希成功之后
 * 两处都只关心"出金"，入金/手动补录一笔入金记录不应该触发这封通知——但两个触发点拿到的都只是
 * kytTxnId，并不知道方向，所以本模块统一在这里查一次交易详情判断方向，调用方不需要自己关心这件事。
 *
 * Outbound Travel Rule "completion notification" email coordinator — once the on-chain hash has been
 * successfully synced/backfilled to Sumsub, sends a notification email with the full transaction info
 * to the completionNotifyEmail configured on the Level Config page. Two trigger points:
 *   1. tr-hash-sync-service.js's syncIfReady() — after the automated sync-back (shared by automated
 *      outbound/inbound) succeeds
 *   2. tr-routes.js's PATCH /txns/:txnId/hash — after a manual outbound (or any TR record) hash
 *      backfill succeeds
 * Both only care about "outbound" — backfilling an inbound record's hash should not trigger this
 * notice — but both trigger points only have a kytTxnId on hand, not the direction, so this module
 * uniformly looks up the transaction detail here to determine direction; callers don't need to worry
 * about it themselves.
 */
const trService = require('./travel-rule-service');
const notify = require('./notification-service');
const levelSettings = require('./level-settings-service');

/**
 * @param {string} kytTxnId - Sumsub KYT/Travel Rule 记录 ID
 * @param {string} envName
 */
async function notifyIfOutboundCompleted(kytTxnId, envName) {
  if (!kytTxnId) return;

  const toEmail = await levelSettings.getCompletionNotifyEmail();
  if (!toEmail) return; // 未配置，静默跳过——这是正常状态，不是异常 / not configured, silently skip — a normal state, not an error

  let record;
  try {
    record = await trService.getKytTransaction(kytTxnId, envName);
  } catch (e) {
    console.warn(`[TR Completion Notify] 获取交易详情失败，跳过完成通知 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
    return;
  }

  if (record?.data?.info?.direction !== 'out') return; // 只覆盖出金，入金记录静默跳过 / outbound only — inbound records are silently skipped

  try {
    await notify.sendTrCompletionEmail({ toEmail, record });
  } catch (e) {
    // 通知失败不应该影响哈希回传/补录本身已经成功这个事实——已经落库/已经回传给 Sumsub 的结果不回滚，
    // 只是记录一条警告，不向上抛出
    // A notification failure must not affect the fact that the hash sync/backfill itself already
    // succeeded — the already-persisted/already-synced-to-Sumsub result isn't rolled back; this just
    // logs a warning, it doesn't rethrow
    console.error(`[TR Completion Notify] 完成通知邮件发送失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }
}

module.exports = { notifyIfOutboundCompleted };
