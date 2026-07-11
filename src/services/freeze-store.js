'use strict';
/**
 * 冻结交易映射表（进程内存存储）
 *
 * 双 key 策略：
 *   sumsub_trTxnId         → entry  （直接 API 方式，TR txnId 已知）
 *   'app:{applicantId}'    → entry  （WebSDK 降级方式，仅知 applicantId）
 *
 * 两个 key 可指向同一个 entry 对象（引用共享），更新后双 key 均反映最新状态。
 *
 * entry 结构：
 *   { fbTxnId, direction, frozenAt, frozen, unfrozenAt?, trRejectedAt? }
 */
const store = new Map();
module.exports = store;
