'use strict';
/**
 * Travel Rule 状态变更 → Fireblocks 冻结/解冻联动。
 * Travel Rule status change → Fireblocks freeze/unfreeze coordination.
 *
 * 冻结记录的存储由调用方注入(见 config.store),本模块不内置任何存储实现——
 * 宿主系统可以用进程内 Map(如本仓库),也可以换成 Redis/数据库等跨实例共享的存储,
 * 只要满足 `store.get(key) → entry | undefined` 且 entry 可被直接修改字段即可。
 *
 * The freeze-record store is injected by the caller (see config.store); this module ships no
 * storage implementation of its own — the host system can use an in-process Map (as this repo
 * does) or swap in Redis/a database for cross-instance sharing, as long as it satisfies
 * `store.get(key) → entry | undefined` with directly-mutable entry fields.
 */
class FreezeCoordinationService {
  /**
   * @param {object} config
   * @param {object} [config.fireblocks] - FireblocksAuthService 实例(单 workspace 场景，与 resolveFireblocks 二选一)
   * @param {(workspaceId: string|null) => object|null} [config.resolveFireblocks] - 按 entry.workspaceId
   *        动态解析对应 FireblocksAuthService 实例(多 workspace 场景)。优先于 config.fireblocks。
   * @param {(workspaceId: string|null) => object|null} [config.resolveFireblocks] - dynamically resolves the
   *        matching FireblocksAuthService instance by entry.workspaceId (multi-workspace scenario). Takes
   *        precedence over config.fireblocks.
   * @param {Map|{get:Function}} config.store - key → entry({fbTxnId, frozen, workspaceId?, unfrozenAt?, trRejectedAt?})
   * @param {(fbTxnId:string, updates:object) => void} [config.onStatusSync] - 冻结状态变化时的回调(如同步到前端事件面板)
   */
  constructor(config = {}) {
    this.resolveFireblocks = typeof config.resolveFireblocks === 'function'
      ? config.resolveFireblocks
      : () => config.fireblocks || null;
    this.store = config.store;
    this.onStatusSync = typeof config.onStatusSync === 'function' ? config.onStatusSync : () => {};
  }

  /**
   * TR 状态变更处理 —— 三路 dispatch：
   *   applicantKytTxnApproved → 解冻
   *   applicantKytOnHold      → 保持冻结，标记待人工审核（独立状态，不与 rejected 混淆）
   *   其余（含 applicantKytTxnRejected）→ 保持冻结，标记已拒绝
   * TR status change handling — three-way dispatch:
   *   applicantKytTxnApproved → unfreeze
   *   applicantKytOnHold      → stays frozen, marked pending manual review (distinct state, not conflated with rejected)
   *   anything else (including applicantKytTxnRejected) → stays frozen, marked rejected
   */
  async handleTrStatusChange(payload) {
    const kytTxnId = payload.kytTxnId || null;
    const applicantId = payload.applicantId || null;
    const type = payload.type;
    const approved = type === 'applicantKytTxnApproved';
    const onHold = type === 'applicantKytOnHold';
    const label = approved ? '✅ 批准' : onHold ? '⏸️ 待人工审核' : '❌ 拒绝';

    const entry = (kytTxnId && this.store.get(kytTxnId))
      || (applicantId && this.store.get(`app:${applicantId}`))
      || null;

    if (!entry) {
      console.log(`[FreezeCoordinationModule] TR ${label} (kytTxnId=${kytTxnId}) 无对应冻结记录,无需操作`);
      return;
    }

    if (!entry.frozen) {
      console.log(`[FreezeCoordinationModule] TR ${label} (fbTxnId=${entry.fbTxnId}) 已不在冻结状态,跳过`);
      return;
    }

    if (approved) {
      const fireblocks = this.resolveFireblocks(entry.workspaceId || null);
      if (!fireblocks?.isConfigured()) {
        console.warn('[FreezeCoordinationModule] Fireblocks API 未配置,无法自动解冻,请手动处理');
        return;
      }
      try {
        await fireblocks.post(`/v1/transactions/${encodeURIComponent(entry.fbTxnId)}/unfreeze`);
        entry.frozen = false;
        entry.unfrozenAt = new Date().toISOString();
        this.onStatusSync(entry.fbTxnId, { frozen: false, unfrozenAt: entry.unfrozenAt });
        console.log(`[FreezeCoordinationModule] 入金交易已解冻 fbTxnId=${entry.fbTxnId} (kytTxnId=${kytTxnId})`);
      } catch (e) {
        console.error('[FreezeCoordinationModule] 解冻失败:', e?.response?.data || e.message);
      }
    } else if (onHold) {
      entry.trOnHoldAt = new Date().toISOString();
      this.onStatusSync(entry.fbTxnId, { trOnHold: true, trOnHoldAt: entry.trOnHoldAt });
      console.warn(`[FreezeCoordinationModule] TR 待人工审核 (fbTxnId=${entry.fbTxnId}),交易保持冻结`);
    } else {
      entry.trRejectedAt = new Date().toISOString();
      this.onStatusSync(entry.fbTxnId, { trRejected: true, trRejectedAt: entry.trRejectedAt });
      console.warn(`[FreezeCoordinationModule] TR 已拒绝 (fbTxnId=${entry.fbTxnId}),交易保持冻结,请人工处理`);
    }
  }
}

module.exports = { FreezeCoordinationService };
