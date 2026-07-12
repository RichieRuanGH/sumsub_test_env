'use strict';
/**
 * 冻结交易映射表（进程内存存储）
 * Frozen transaction map (in-process in-memory store)
 *
 * 双 key 策略：
 * Dual-key strategy:
 *   sumsub_trTxnId         → entry  （直接 API 方式，TR txnId 已知）
 *   sumsub_trTxnId         → entry  (direct API mode, TR txnId already known)
 *   'app:{applicantId}'    → entry  （WebSDK 降级方式，仅知 applicantId）
 *   'app:{applicantId}'    → entry  (WebSDK fallback mode, only applicantId known)
 *
 * 两个 key 可指向同一个 entry 对象（引用共享），更新后双 key 均反映最新状态。
 * Both keys can point to the same entry object (shared reference); updating one reflects the latest state on both.
 *
 * entry 结构：
 * entry structure:
 *   { fbTxnId, direction, frozenAt, frozen, unfrozenAt?, trRejectedAt? }
 */
const store = new Map();
module.exports = store;
