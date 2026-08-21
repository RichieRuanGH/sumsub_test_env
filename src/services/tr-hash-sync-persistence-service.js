'use strict';
/**
 * 出金 Travel Rule 链上哈希回传映射表的持久化层（travel_rule_hash_sync_pending）。
 * 2026-08-08 替换 tr-hash-sync-store.js 的纯内存 Map——原因见该表的建表 SQL
 * （docker/init_tr_hash_sync_pending.sql）注释：内存实现下，Fireblocks「交易完成」webhook
 * 如果恰好在服务重启窗口期内到达，登记记录会丢失，链上哈希永远无法回传，且不报错、不重试。
 *
 * 与本项目其余 *-persistence-service.js 相同的 fail-open 约定：数据库不可用/查询失败时静默降级
 * （console.warn，返回 null/空数组/空数组），不影响 Fireblocks/Sumsub webhook 主流程本身——
 * 这与旧的纯内存实现"从不依赖数据库"不同，本模块要求数据库可用才能发挥持久化保护；数据库不可用
 * 时哈希回传这个能力本身会不可用（与本项目其余依赖数据库的自动化能力一致，DB 在
 * docker-compose.yml 里是常驻核心服务，非可选组件）。
 *
 * Persistence layer for the outgoing-transfer Travel Rule on-chain hash sync-back map
 * (travel_rule_hash_sync_pending). Replaces tr-hash-sync-store.js's plain in-memory Map as of
 * 2026-08-08 — see the table's DDL comment (docker/init_tr_hash_sync_pending.sql) for why: under the
 * in-memory implementation, if Fireblocks' "transaction completed" webhook happened to arrive during
 * a service-restart window, the pending entry was lost, the on-chain hash could never be synced
 * back, and this failed silently with no retry.
 *
 * Follows the same fail-open convention as every other *-persistence-service.js in this project:
 * database unavailability/query failures degrade silently (console.warn, returning null/empty
 * arrays), never affecting the Fireblocks/Sumsub webhook main flow itself — unlike the old
 * pure-in-memory implementation ("never depends on the database"), this module requires the
 * database to be available for the persistence protection to actually apply; when the database is
 * unavailable, the hash sync-back capability itself becomes unavailable (consistent with every other
 * DB-dependent automation capability in this project — the DB is a permanent core service in
 * docker-compose.yml, not an optional component).
 */
const dbClient = require('./db-client');

const COLUMNS = `fb_txn_id, applicant_id, env, client_id, kyt_txn_id, txn_hash, status, last_error, created_at, updated_at`;

/** 登记/覆盖一条待同步条目（同一 fbTxnId 重复登记时覆盖，正常流程下不应发生，属防御性处理） */
/** Registers/overwrites a pending-sync entry (re-registering the same fbTxnId overwrites it — shouldn't happen in the normal flow, this is defensive handling) */
async function upsert({ fbTxnId, applicantId, env, clientId, kytTxnId }) {
  if (!dbClient.isConfigured() || !fbTxnId) return null;
  try {
    const result = await dbClient.query(
      `INSERT INTO travel_rule_hash_sync_pending (fb_txn_id, applicant_id, env, client_id, kyt_txn_id)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (fb_txn_id) DO UPDATE SET
         applicant_id = EXCLUDED.applicant_id, env = EXCLUDED.env, client_id = EXCLUDED.client_id,
         kyt_txn_id = COALESCE(EXCLUDED.kyt_txn_id, travel_rule_hash_sync_pending.kyt_txn_id),
         status = 'pending', last_error = NULL, updated_at = NOW()
       RETURNING ${COLUMNS}`,
      [fbTxnId, applicantId || null, env || null, clientId || null, kytTxnId || null]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[TR Hash Sync Persist] 登记失败 (fbTxnId=${fbTxnId}):`, e.message);
    return null;
  }
}

/** 按 fbTxnId 补全 kytTxnId（分支2 WebSDK 场景，applicantKytTxnCreated webhook 到达时调用），返回更新后的完整行；未命中返回 null */
/** Fills in kytTxnId by fbTxnId (Branch 2 WebSDK scenario, called when the applicantKytTxnCreated webhook arrives); returns the full updated row, or null on no match */
async function updateKytTxnId(fbTxnId, kytTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId || !kytTxnId) return null;
  try {
    const result = await dbClient.query(
      `UPDATE travel_rule_hash_sync_pending SET kyt_txn_id = $2, updated_at = NOW()
       WHERE fb_txn_id = $1 RETURNING ${COLUMNS}`,
      [fbTxnId, kytTxnId]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[TR Hash Sync Persist] 补全 kytTxnId 失败 (fbTxnId=${fbTxnId}):`, e.message);
    return null;
  }
}

/** 按 fbTxnId 补全 txnHash（Fireblocks transaction.status.updated(COMPLETED) webhook 到达时调用），返回更新后的完整行；未命中（非本系统登记的交易）返回 null */
/** Fills in txnHash by fbTxnId (called when Fireblocks' transaction.status.updated(COMPLETED) webhook arrives); returns the full updated row, or null on no match (not a transaction this system registered) */
async function updateTxnHash(fbTxnId, txnHash) {
  if (!dbClient.isConfigured() || !fbTxnId || !txnHash) return null;
  try {
    const result = await dbClient.query(
      `UPDATE travel_rule_hash_sync_pending SET txn_hash = $2, updated_at = NOW()
       WHERE fb_txn_id = $1 RETURNING ${COLUMNS}`,
      [fbTxnId, txnHash]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[TR Hash Sync Persist] 补全 txnHash 失败 (fbTxnId=${fbTxnId}):`, e.message);
    return null;
  }
}

/**
 * 按 applicantId 查出所有仍待补全 kytTxnId 的候选条目——供 applicantKytTxnCreated webhook 到达时，
 * 与 pending-store-utils.js 的 disambiguateCandidates() 配合，在同一 applicantId 下有 2+ 条并发
 * 待定记录时用外部 txnId 精确消歧（该工具函数只要求候选对象有 fbTxnId 字段，这里做一次字段名转换）。
 * Finds every candidate entry still awaiting a kytTxnId, for the given applicantId — used together
 * with pending-store-utils.js's disambiguateCandidates() when the applicantKytTxnCreated webhook
 * arrives and 2+ concurrent pending entries exist under the same applicantId, to disambiguate via
 * the external txnId (that utility only requires candidates to carry an fbTxnId field; a field-name
 * translation happens here).
 */
async function findPendingCandidatesByApplicantId(applicantId) {
  if (!dbClient.isConfigured() || !applicantId) return [];
  try {
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_hash_sync_pending WHERE applicant_id = $1 AND kyt_txn_id IS NULL`,
      [applicantId]
    );
    return result.rows.map(row => ({ ...row, fbTxnId: row.fb_txn_id }));
  } catch (e) {
    console.warn(`[TR Hash Sync Persist] 查询待定候选失败 (applicantId=${applicantId}):`, e.message);
    return [];
  }
}

/**
 * 按 fbTxnId（本表主键）直查一条仍待补全 kytTxnId 的条目。供 applicantKytTxnCreated webhook 的
 * 主路径使用——webhook payload 自带的 kytDataTxnId 就是我方提交时植入的 fbTxnId 回显，用它直接
 * 命中主键即可，不需要先按 applicantId 收集候选再消歧（见 pending-store-utils.js 头部注释里
 * 关于"歧义从何而来"的说明：歧义只在按 applicantId 定位时才存在）。
 * 仍带 kyt_txn_id IS NULL 条件，语义与 findPendingCandidatesByApplicantId() 保持一致——已经绑过
 * 的条目不应被重复绑定（Sumsub webhook 重推时会走到这里）。
 *
 * Directly looks up a single entry still awaiting a kytTxnId by fbTxnId (this table's primary key).
 * Used as the primary path for the applicantKytTxnCreated webhook — the payload's own kytDataTxnId
 * is the echo of the fbTxnId we planted at submission time, so it hits the primary key directly and
 * needs no applicantId candidate-gathering + disambiguation step (see the header comment in
 * pending-store-utils.js on where the ambiguity comes from: it only exists when locating by
 * applicantId).
 * The kyt_txn_id IS NULL condition is retained for semantic parity with
 * findPendingCandidatesByApplicantId() — an already-bound entry must not be re-bound (this path is
 * reached again whenever Sumsub redelivers the webhook).
 */
async function getPendingByFbTxnId(fbTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId) return null;
  try {
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_hash_sync_pending WHERE fb_txn_id = $1 AND kyt_txn_id IS NULL`,
      [fbTxnId]
    );
    const row = result.rows[0];
    return row ? { ...row, fbTxnId: row.fb_txn_id } : null;
  } catch (e) {
    console.warn(`[TR Hash Sync Persist] 按 fbTxnId 直查待定条目失败 (fbTxnId=${fbTxnId}):`, e.message);
    return null;
  }
}

/** 回传成功后删除该条目（两个条件都已满足并成功同步给 Sumsub，无需再保留） */
/** Deletes the entry after a successful sync-back (both conditions were met and successfully synced to Sumsub, no need to keep it) */
async function remove(fbTxnId) {
  if (!dbClient.isConfigured() || !fbTxnId) return;
  try {
    await dbClient.query(`DELETE FROM travel_rule_hash_sync_pending WHERE fb_txn_id = $1`, [fbTxnId]);
  } catch (e) {
    console.warn(`[TR Hash Sync Persist] 删除失败 (fbTxnId=${fbTxnId}):`, e.message);
  }
}

/**
 * 回传调用失败时标记为 'failed'（保留该行，不删除）——与旧的纯内存实现不同，旧实现失败后直接
 * 丢弃条目、不留痕迹；现在留一条可查询的记录供人工排查（如需重试，人工用已有的
 * PATCH /api/tr/txns/:txnId/hash 接口手动补，或该 fbTxnId 后续若再次收到 kytTxnId/txnHash 更新
 * 也会自然重新尝试一次，并非彻底不可恢复）。
 * Marks the entry 'failed' on a sync-back call failure (keeps the row, doesn't delete it) — unlike
 * the old pure-in-memory implementation, which discarded the entry on failure with no trace left
 * behind; now a queryable record remains for manual troubleshooting (to retry, use the existing
 * manual PATCH /api/tr/txns/:txnId/hash endpoint, or a later kytTxnId/txnHash update for the same
 * fbTxnId will naturally re-attempt it — not permanently unrecoverable).
 */
async function markFailed(fbTxnId, errorMessage) {
  if (!dbClient.isConfigured() || !fbTxnId) return;
  try {
    await dbClient.query(
      `UPDATE travel_rule_hash_sync_pending SET status = 'failed', last_error = $2, updated_at = NOW() WHERE fb_txn_id = $1`,
      [fbTxnId, errorMessage || null]
    );
  } catch (e) {
    console.warn(`[TR Hash Sync Persist] 标记失败状态失败 (fbTxnId=${fbTxnId}):`, e.message);
  }
}

module.exports = { upsert, updateKytTxnId, updateTxnHash, getPendingByFbTxnId, findPendingCandidatesByApplicantId, remove, markFailed };
