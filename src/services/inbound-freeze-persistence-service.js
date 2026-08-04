'use strict';
/**
 * 入金 After Deposit 冻结映射的持久化服务：把 freeze-store.js（进程内存 Map，服务重启即丢失）
 * 里的每一条冻结记录同步写入 travel_rule_inbound_freezes 表，并在应用启动时（见 src/index.js）
 * 把仍处于 frozen=true 的行重新加载回 freeze-store.js，使冻结映射能跨重启存活。
 *
 * 与 freeze-store.js 的关系：freeze-store.js 的内存 Map 仍是当前请求生命周期内驱动
 * 冻结/解冻决策的直接依据（freeze-coordination.service.js 只认它），本服务是它的"影子"——
 * 每次内存 Map 发生变化（冻结/解冻/onHold/rejected）都尽量同步一份到这里，数据库不可用/
 * 写入失败一律静默降级（console.warn），绝不影响冻结/解冻本身的结果。
 *
 * Persistence service for the inbound After Deposit freeze mapping: mirrors every freeze record
 * in freeze-store.js (an in-process in-memory Map, lost on service restart) into the
 * travel_rule_inbound_freezes table, and on app startup (see src/index.js) reloads rows still in
 * frozen=true state back into freeze-store.js, letting the freeze mapping survive a restart.
 *
 * Relationship to freeze-store.js: its in-memory Map remains the direct source of truth driving
 * freeze/unfreeze decisions within a request's lifecycle (freeze-coordination.service.js only
 * consults it); this service is its "shadow" — every time the in-memory Map changes
 * (freeze/unfreeze/onHold/rejected), a best-effort mirror write happens here. Database
 * unavailability/write failure always degrades silently (console.warn), never affecting the
 * freeze/unfreeze outcome itself.
 */
const dbClient = require('./db-client');

const COLUMNS = `id, fb_txn_id, kyt_txn_id, applicant_id, direction, workspace_id,
  frozen, frozen_at, unfrozen_at, tr_on_hold_at, tr_rejected_at, created_at, updated_at`;

/** 登记一条新的冻结记录（幂等：同一 fbTxnId 重复登记视为更新） */
/** Registers a new freeze record (idempotent: re-registering the same fbTxnId is treated as an update) */
async function register({ fbTxnId, kytTxnId, applicantId, direction, workspaceId, frozenAt }) {
  if (!dbClient.isConfigured() || !fbTxnId) return null;
  try {
    const result = await dbClient.query(
      `INSERT INTO travel_rule_inbound_freezes
         (fb_txn_id, kyt_txn_id, applicant_id, direction, workspace_id, frozen, frozen_at)
       VALUES ($1,$2,$3,$4,$5,true,$6)
       ON CONFLICT (fb_txn_id) DO UPDATE SET
         kyt_txn_id   = COALESCE(EXCLUDED.kyt_txn_id, travel_rule_inbound_freezes.kyt_txn_id),
         applicant_id = COALESCE(EXCLUDED.applicant_id, travel_rule_inbound_freezes.applicant_id),
         workspace_id = COALESCE(EXCLUDED.workspace_id, travel_rule_inbound_freezes.workspace_id),
         frozen       = true,
         frozen_at    = EXCLUDED.frozen_at,
         updated_at   = NOW()
       RETURNING ${COLUMNS}`,
      [fbTxnId, kytTxnId || null, applicantId || null, direction || 'in', workspaceId || null, frozenAt || new Date().toISOString()]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Inbound Freeze Persist] 登记失败 (fbTxnId=${fbTxnId}):`, e.message);
    return null;
  }
}

/** 按 kytTxnId 或 applicantId 查找一条仍处于冻结状态的记录（两者任一命中即可，kytTxnId 优先） */
/** Looks up a still-frozen record by kytTxnId or applicantId (either match is enough, kytTxnId takes priority) */
async function findActive(kytTxnId, applicantId) {
  if (!dbClient.isConfigured() || (!kytTxnId && !applicantId)) return null;
  try {
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_inbound_freezes
       WHERE frozen = true AND ((kyt_txn_id = $1 AND $1 IS NOT NULL) OR (applicant_id = $2 AND $2 IS NOT NULL))
       ORDER BY (kyt_txn_id = $1) DESC, created_at DESC
       LIMIT 1`,
      [kytTxnId || null, applicantId || null]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Inbound Freeze Persist] 查询失败 (kytTxnId=${kytTxnId}, applicantId=${applicantId}):`, e.message);
    return null;
  }
}

/** 列出应用启动时需要重新加载回 freeze-store.js 内存 Map 的所有活跃（仍冻结）记录 */
/** Lists all active (still frozen) records to reload into freeze-store.js's in-memory Map on app startup */
async function listActive() {
  if (!dbClient.isConfigured()) return [];
  try {
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_inbound_freezes WHERE frozen = true ORDER BY created_at DESC`
    );
    return result.rows;
  } catch (e) {
    console.warn('[Inbound Freeze Persist] 加载活跃冻结记录失败:', e.message);
    return [];
  }
}

async function markUnfrozen(fbTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId) return;
  try {
    await dbClient.query(
      `UPDATE travel_rule_inbound_freezes SET frozen = false, unfrozen_at = NOW(), updated_at = NOW() WHERE fb_txn_id = $1`,
      [fbTxnId]
    );
  } catch (e) {
    console.warn(`[Inbound Freeze Persist] 更新解冻状态失败 (fbTxnId=${fbTxnId}):`, e.message);
  }
}

async function markOnHold(fbTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId) return;
  try {
    await dbClient.query(
      `UPDATE travel_rule_inbound_freezes SET tr_on_hold_at = NOW(), updated_at = NOW() WHERE fb_txn_id = $1`,
      [fbTxnId]
    );
  } catch (e) {
    console.warn(`[Inbound Freeze Persist] 更新 on-hold 状态失败 (fbTxnId=${fbTxnId}):`, e.message);
  }
}

async function markRejected(fbTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId) return;
  try {
    await dbClient.query(
      `UPDATE travel_rule_inbound_freezes SET tr_rejected_at = NOW(), updated_at = NOW() WHERE fb_txn_id = $1`,
      [fbTxnId]
    );
  } catch (e) {
    console.warn(`[Inbound Freeze Persist] 更新拒绝状态失败 (fbTxnId=${fbTxnId}):`, e.message);
  }
}

module.exports = { register, findActive, listActive, markUnfrozen, markOnHold, markRejected };
