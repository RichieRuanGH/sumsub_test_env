'use strict';
/**
 * 出金受益人档案「待捕获」映射表的持久化层（travel_rule_counterparty_capture_pending）。
 * 2026-08-13 替换 counterparty-profile-capture-store.js 的纯内存 Map——原因见该表的建表 SQL
 * （docker/init_counterparty_capture_pending.sql）注释：内存实现下，Sumsub 的
 * applicantKytTxnCreated / applicantKytTxnApproved webhook 如果恰好在服务重启窗口期内到达，
 * 登记记录会丢失，受益人档案永远不会被自动捕获，且不报错、不重试。写法与
 * tr-hash-sync-persistence-service.js（2026-08-08 同类修复）完全对称。
 *
 * 与本项目其余 *-persistence-service.js 相同的 fail-open 约定：数据库不可用/查询失败时静默降级
 * （console.warn，返回 null/空数组），不影响 Fireblocks/Sumsub webhook 主流程本身——这与旧的纯
 * 内存实现"从不依赖数据库"不同，本模块要求数据库可用才能发挥持久化保护；数据库不可用时受益人档案
 * 自动捕获这个能力本身会不可用（与本项目其余依赖数据库的自动化能力一致）。
 *
 * Persistence layer for the outbound counterparty (beneficiary) profile "pending capture" map
 * (travel_rule_counterparty_capture_pending). Replaces counterparty-profile-capture-store.js's plain
 * in-memory Map as of 2026-08-13 — see the table's DDL comment
 * (docker/init_counterparty_capture_pending.sql) for why: under the in-memory implementation, if
 * Sumsub's applicantKytTxnCreated / applicantKytTxnApproved webhook happened to arrive during a
 * service-restart window, the pending entry was lost and the counterparty profile would never be
 * auto-captured, failing silently with no retry. Written symmetrically to
 * tr-hash-sync-persistence-service.js (the same class of fix, 2026-08-08).
 *
 * Follows the same fail-open convention as every other *-persistence-service.js in this project:
 * database unavailability/query failures degrade silently (console.warn, returning null/empty
 * arrays), never affecting the Fireblocks/Sumsub webhook main flow itself — unlike the old
 * pure-in-memory implementation ("never depends on the database"), this module requires the database
 * to be available for the persistence protection to actually apply; when the database is unavailable,
 * the counterparty-profile auto-capture capability itself becomes unavailable (consistent with every
 * other DB-dependent automation capability in this project).
 */
const dbClient = require('./db-client');

const COLUMNS = `fb_txn_id, applicant_id, sender_wallet_address, counterparty_wallet_address,
  currency_code, crypto_chain, env, client_id, kyt_txn_id, created_at, updated_at`;

/** 登记/覆盖一条待捕获条目（同一 fbTxnId 重复登记时覆盖，正常流程下不应发生，属防御性处理） */
/** Registers/overwrites a pending-capture entry (re-registering the same fbTxnId overwrites it — shouldn't happen in the normal flow, this is defensive handling) */
async function upsert({ fbTxnId, applicantId, senderWallet, counterpartyWallet, currencyCode, cryptoChain, env, clientId }) {
  if (!dbClient.isConfigured() || !fbTxnId) return null;
  try {
    const result = await dbClient.query(
      `INSERT INTO travel_rule_counterparty_capture_pending
         (fb_txn_id, applicant_id, sender_wallet_address, counterparty_wallet_address, currency_code, crypto_chain, env, client_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (fb_txn_id) DO UPDATE SET
         applicant_id = EXCLUDED.applicant_id,
         sender_wallet_address = EXCLUDED.sender_wallet_address,
         counterparty_wallet_address = EXCLUDED.counterparty_wallet_address,
         currency_code = EXCLUDED.currency_code,
         crypto_chain = EXCLUDED.crypto_chain,
         env = EXCLUDED.env,
         client_id = EXCLUDED.client_id,
         kyt_txn_id = NULL,
         updated_at = NOW()
       RETURNING ${COLUMNS}`,
      [fbTxnId, applicantId || null, senderWallet || null, counterpartyWallet || null, currencyCode || null, cryptoChain || null, env || null, clientId || null]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Counterparty Capture Persist] 登记失败 (fbTxnId=${fbTxnId}):`, e.message);
    return null;
  }
}

/** 按 applicantId 查出所有仍待补全 kytTxnId 的候选条目，供 pending-store-utils.js 的 disambiguateCandidates() 消歧用（返回行需要 fbTxnId 字段，这里做一次字段名转换） */
/** Finds every candidate entry still awaiting a kytTxnId, for the given applicantId — for disambiguation via pending-store-utils.js's disambiguateCandidates() (which requires an fbTxnId field, translated here) */
async function findPendingCandidatesByApplicantId(applicantId) {
  if (!dbClient.isConfigured() || !applicantId) return [];
  try {
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_counterparty_capture_pending WHERE applicant_id = $1 AND kyt_txn_id IS NULL`,
      [applicantId]
    );
    return result.rows.map(row => ({ ...row, fbTxnId: row.fb_txn_id }));
  } catch (e) {
    console.warn(`[Counterparty Capture Persist] 查询待定候选失败 (applicantId=${applicantId}):`, e.message);
    return [];
  }
}

/**
 * 按 fbTxnId（本表主键）直查一条仍待补全 kytTxnId 的条目——applicantKytTxnCreated webhook 的主路径。
 * 与 tr-hash-sync-persistence-service.js 的同名方法同一设计意图，详见那边的注释。
 * Directly looks up a single entry still awaiting a kytTxnId by fbTxnId (this table's primary key) —
 * the primary path for the applicantKytTxnCreated webhook. Same design intent as the same-named
 * method in tr-hash-sync-persistence-service.js; see the comment there.
 */
async function getPendingByFbTxnId(fbTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId) return null;
  try {
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_counterparty_capture_pending WHERE fb_txn_id = $1 AND kyt_txn_id IS NULL`,
      [fbTxnId]
    );
    const row = result.rows[0];
    return row ? { ...row, fbTxnId: row.fb_txn_id } : null;
  } catch (e) {
    console.warn(`[Counterparty Capture Persist] 按 fbTxnId 直查待定条目失败 (fbTxnId=${fbTxnId}):`, e.message);
    return null;
  }
}

/** 按 fbTxnId 补全 kytTxnId（applicantKytTxnCreated webhook 到达时调用），返回更新后的完整行；未命中返回 null */
/** Fills in kytTxnId by fbTxnId (called when the applicantKytTxnCreated webhook arrives); returns the full updated row, or null on no match */
async function updateKytTxnId(fbTxnId, kytTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId || !kytTxnId) return null;
  try {
    const result = await dbClient.query(
      `UPDATE travel_rule_counterparty_capture_pending SET kyt_txn_id = $2, updated_at = NOW()
       WHERE fb_txn_id = $1 RETURNING ${COLUMNS}`,
      [fbTxnId, kytTxnId]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Counterparty Capture Persist] 补全 kytTxnId 失败 (fbTxnId=${fbTxnId}):`, e.message);
    return null;
  }
}

/** 按 kytTxnId 查找待捕获条目（applicantKytTxnApproved webhook 到达时用，此时 kyt_txn_id 已在上一步补全）；未命中返回 null */
/** Finds a pending-capture entry by kytTxnId (used when the applicantKytTxnApproved webhook arrives, by which point kyt_txn_id was already filled in); returns null on no match */
async function findByKytTxnId(kytTxnId) {
  if (!dbClient.isConfigured() || !kytTxnId) return null;
  try {
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_counterparty_capture_pending WHERE kyt_txn_id = $1 LIMIT 1`,
      [kytTxnId]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Counterparty Capture Persist] 按 kytTxnId 查询失败 (kytTxnId=${kytTxnId}):`, e.message);
    return null;
  }
}

/** 捕获流程结束后删除该条目（不管捕获成功与否都会调用，与旧的内存实现在 finally 里无条件 delete 的行为一致） */
/** Deletes the entry once the capture flow finishes (called regardless of whether the capture itself succeeded, matching the old in-memory implementation's unconditional delete in its finally block) */
async function remove(fbTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId) return;
  try {
    await dbClient.query(`DELETE FROM travel_rule_counterparty_capture_pending WHERE fb_txn_id = $1`, [fbTxnId]);
  } catch (e) {
    console.warn(`[Counterparty Capture Persist] 删除失败 (fbTxnId=${fbTxnId}):`, e.message);
  }
}

module.exports = { upsert, getPendingByFbTxnId, findPendingCandidatesByApplicantId, updateKytTxnId, findByKytTxnId, remove };
