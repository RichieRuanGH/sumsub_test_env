'use strict';
/**
 * Applicant 持久化服务：将「本系统创建 → Sumsub 确认创建 → Sumsub 审核通过」
 * Applicant persistence service: writes an Applicant to the travel_rule_applicants table
 * only once all three conditions are met — "created by this system → Sumsub confirms creation → Sumsub review approved"
 * 三个条件全部满足的 Applicant 写入 travel_rule_applicants 表。
 *
 * 数据库不可用/未配置时一律静默跳过（console.warn），绝不影响 Sumsub Webhook
 * If the database is unavailable/not configured, always silently skip (console.warn) — never affect the Sumsub Webhook
 * 主流程或 Travel Rule 冻结/解冻联动——这是与 freeze-coordinator-service.js
 * main flow or Travel Rule freeze/unfreeze linkage — this is a side-path logic parallel to and non-interfering with freeze-coordinator-service.js
 * 并列、互不干扰的旁路逻辑。
 */
const reviewStore = require('./applicant-review-store');
const dbClient     = require('./db-client');

async function persistIfReady(applicantId, entry) {
  if (!entry.createdConfirmed || !entry.approved) return;

  if (!dbClient.isConfigured()) {
    console.warn(`[Applicant Persist] 数据库未配置，跳过写入 (applicantId=${applicantId})`);
    reviewStore.delete(applicantId);
    return;
  }

  try {
    await dbClient.query(
      `INSERT INTO travel_rule_applicants
         (sumsub_applicant_id, external_user_id, applicant_type, level_name, env, info, review_status, approved_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'approved', NOW())
       ON CONFLICT (sumsub_applicant_id) DO NOTHING`,
      [
        applicantId,
        entry.externalUserId,
        entry.type,
        entry.levelName || null,
        entry.env,
        JSON.stringify(entry.info || {}),
      ]
    );
    console.log(`[Applicant Persist] 已写入 travel_rule_applicants (applicantId=${applicantId}, userId=${entry.externalUserId})`);
  } catch (e) {
    console.warn(`[Applicant Persist] 写入失败 (applicantId=${applicantId}):`, e.message);
  } finally {
    reviewStore.delete(applicantId);
  }
}

/** Sumsub Webhook: applicantCreated */
async function handleApplicantCreatedWebhook(payload) {
  const applicantId = payload.applicantId || payload.externalUserId;
  if (!applicantId) return;
  const entry = reviewStore.get(applicantId);
  if (!entry) return; // 非本系统创建的 Applicant，忽略 / Applicant not created by this system, ignore

  entry.createdConfirmed = true;
  console.log(`[Applicant Persist] 收到创建确认 (applicantId=${applicantId})`);
  await persistIfReady(applicantId, entry);
}

/** Sumsub Webhook: applicantReviewed */
async function handleApplicantReviewedWebhook(payload) {
  const applicantId = payload.applicantId;
  if (!applicantId) return;
  const entry = reviewStore.get(applicantId);
  if (!entry) return; // 非本系统创建的 Applicant，忽略 / Applicant not created by this system, ignore

  const reviewAnswer = payload.reviewResult?.reviewAnswer;
  if (reviewAnswer !== 'GREEN') {
    console.log(`[Applicant Persist] 审核未通过 (applicantId=${applicantId}, reviewAnswer=${reviewAnswer})，不写入数据库`);
    reviewStore.delete(applicantId);
    return;
  }

  entry.approved = true;
  console.log(`[Applicant Persist] 收到审核通过 (applicantId=${applicantId})`);
  await persistIfReady(applicantId, entry);
}

/**
 * 查询已批准的 Applicant 列表，供前端下拉框选择发送方/受益人。
 * Queries the list of approved Applicants, for the frontend dropdown to select sender/beneficiary.
 * 数据库未配置或查询失败时返回空数组（前端优雅降级为手动输入）。
 * Returns an empty array if the database is not configured or the query fails (frontend gracefully degrades to manual input).
 */
async function listApprovedApplicants({ type, env } = {}) {
  if (!dbClient.isConfigured()) return [];

  const conditions = [];
  const params = [];
  if (type) { params.push(type); conditions.push(`applicant_type = $${params.length}`); }
  if (env)  { params.push(env);  conditions.push(`env = $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const result = await dbClient.query(
      `SELECT sumsub_applicant_id, external_user_id, applicant_type, env, info, approved_at
       FROM travel_rule_applicants ${where}
       ORDER BY approved_at DESC
       LIMIT 200`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Applicant Persist] 查询列表失败:', e.message);
    return [];
  }
}

module.exports = {
  handleApplicantCreatedWebhook,
  handleApplicantReviewedWebhook,
  listApprovedApplicants,
};
