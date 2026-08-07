'use strict';
/**
 * 冻结交易映射表（进程内存存储）
 * Frozen transaction map (in-process in-memory store)
 *
 * 三 key 策略：
 * Triple-key strategy:
 *   'fb:{fbTxnId}'         → entry  （每条 entry 必有，唯一稳定、永不冲突的 key）
 *   'fb:{fbTxnId}'         → entry  (always present for every entry — the one stable key guaranteed never to collide)
 *   sumsub_kytTxnId        → entry  （直接 API 方式冻结时已知；WebSDK 方式则由
 *                                     freeze-coordinator-service.js 在收到 applicantKytTxnCreated
 *                                     webhook 后补registered）
 *   sumsub_kytTxnId        → entry  (known at freeze time for the direct-API mode; for the WebSDK
 *                                     mode, backfilled by freeze-coordinator-service.js once the
 *                                     applicantKytTxnCreated webhook arrives)
 *   'app:{applicantId}'    → entry  （WebSDK 降级方式的兜底 key，仅知 applicantId）
 *   'app:{applicantId}'    → entry  (fallback key for the WebSDK mode, only applicantId known)
 *
 * 重要限制 / Important caveat：
 * 'app:{applicantId}' 是 Map.set 覆盖语义——同一 applicantId 下若同时存在 ≥2 笔待处理的冻结记录
 * （例如同一用户短时间内两笔入金都走 WebSDK 降级流程），后注册的会覆盖先注册的，该 key 就不再能
 * 唯一定位任何一笔交易。这正是它只能作为"兜底"、而不能作为主查找路径的原因——真正可靠的路径是
 * 上面的 sumsub_kytTxnId key，一旦 freeze-coordinator-service.js 完成 applicantId → kytTxnId 的
 * 消歧绑定（见该文件的 handleApplicantKytTxnCreatedWebhook()），后续 applicantKytTxnApproved 就能
 * 精确命中，不再依赖这个会被覆盖的 applicantId 兜底 key。'fb:{fbTxnId}' key 的作用就是让每条 entry
 * 始终可被稳定地枚举到（见 findPendingByApplicantId()），不会因为 applicantId key 被覆盖而彻底丢失。
 * 'app:{applicantId}' uses Map.set overwrite semantics — when 2+ pending freeze records genuinely
 * exist under the same applicantId at once (e.g. the same user has two deposits in flight, both
 * falling back to WebSDK), whichever registers later overwrites the earlier one, and the key can no
 * longer uniquely locate either transaction. That's exactly why it can only serve as a *fallback*,
 * never the primary lookup path — the reliable path is the sumsub_kytTxnId key above, which
 * freeze-coordinator-service.js populates once it disambiguates applicantId → kytTxnId (see that
 * file's handleApplicantKytTxnCreatedWebhook()), after which applicantKytTxnApproved resolves
 * precisely and no longer depends on the overwrite-prone applicantId fallback. The 'fb:{fbTxnId}'
 * key exists so every entry stays reliably enumerable (see findPendingByApplicantId() below) even
 * while its applicantId key has been clobbered by a later registration.
 *
 * entry 结构（新增 applicantId / kytTxnId 字段，供上述消歧使用）：
 * entry structure (applicantId / kytTxnId fields added, used for the disambiguation above):
 *   { fbTxnId, direction, frozenAt, frozen, workspaceId?, applicantId?, kytTxnId?, unfrozenAt?, trRejectedAt? }
 */
const store = new Map();

/**
 * 按 applicantId 找出所有仍处于冻结中、且尚未绑定专属 kytTxnId key 的候选 entry。
 * 只遍历 'fb:' 前缀键——它与每条 entry 一一对应，其余 key（kytTxnId/app:）可能与之指向同一个
 * entry 对象，混着遍历会重复计数。
 * Finds every entry still frozen and not yet bound to a dedicated kytTxnId key, by applicantId.
 * Only iterates 'fb:'-prefixed keys — they map one-to-one with each entry, while the other keys
 * (kytTxnId/app:) may point at the same entry object, so mixing them in would double-count.
 */
function findPendingByApplicantId(applicantId) {
  const pending = [];
  for (const [key, entry] of store.entries()) {
    if (!key.startsWith('fb:')) continue;
    if (entry.applicantId === applicantId && entry.frozen && !entry.kytTxnId) pending.push(entry);
  }
  return pending;
}

// 挂在 store（Map 实例）本身上导出，不改变现有全部调用方
// `const freezeStore = require('./freeze-store'); freezeStore.get/set(...)` 的用法。
// Attached directly onto store (the Map instance) so every existing caller's
// `const freezeStore = require('./freeze-store'); freezeStore.get/set(...)` usage keeps working unchanged.
store.findPendingByApplicantId = findPendingByApplicantId;

module.exports = store;
