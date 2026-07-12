'use strict';
/**
 * Sumsub Applicant 查找/创建服务（KYC/KYB）。
 * Sumsub Applicant lookup/creation service (KYC/KYB).
 */
const config       = require('../config');
const { sumsubGet, sumsubPost, strictEncode, resolveEnv } = require('./sumsub-client');
const reviewStore  = require('./applicant-review-store');

const { kycLevelIndividual, kycLevelCompany } = config.sumsub;

/**
 * 通过 applicantId 获取 applicant 详情。
 * Fetches applicant details by applicantId.
 */
async function getApplicant(applicantId, envName) {
  return sumsubGet(`/resources/applicants/${applicantId}/one`, envName);
}

/**
 * 通过 externalUserId 查找 applicant，不存在返回 null。
 * Finds an applicant by externalUserId, returning null if it does not exist.
 */
async function findApplicant(externalUserId, envName) {
  try {
    return await sumsubGet(
      `/resources/applicants/-;externalUserId=${encodeURIComponent(externalUserId)}/one`,
      envName
    );
  } catch (e) {
    if (e?.response?.status === 404) return null;
    throw e;
  }
}

/**
 * 查找或创建 applicant。
 * Finds or creates an applicant.
 * 返回 { created: bool, applicant }
 * Returns { created: bool, applicant }
 *
 * 检查逻辑：先按 externalUserId（即传入的 userId）查找是否已有 applicant，
 * Check logic: first look up whether an applicant already exists by externalUserId (i.e. the passed-in userId);
 * 若存在则直接复用；若不存在，则按客户类型创建，KYC/KYB level 默认：
 * if it exists, reuse it directly; if not, create one based on customer type, with default KYC/KYB level:
 *   individual → config.sumsub.kycLevelIndividual
 *   company    → config.sumsub.kycLevelCompany
 * （与 Travel Rule SDK 使用的 trLevelName 是两个不同的 level，互不影响）
 * (this is a different level from the trLevelName used by the Travel Rule SDK; they do not affect each other)
 *
 * options.type:      'individual'（默认）| 'company'
 * options.type:      'individual' (default) | 'company'
 * options.info:       applicant 基础信息
 * options.info:       basic applicant information
 *   Individual: { firstName, lastName, country }
 *   Company:    { companyName, registrationNumber, country }
 * options.levelName: 显式覆盖创建时使用的 level（不传则按 type 自动选择 KYC/KYB level）
 * options.levelName: explicitly overrides the level used at creation (if omitted, the KYC/KYB level is auto-selected by type)
 * options.env:        'sandbox' | 'production'（默认 config.sumsub.defaultEnv）
 * options.env:        'sandbox' | 'production' (default config.sumsub.defaultEnv)
 */
async function getOrCreateApplicant(externalUserId, options = {}) {
  const { type = 'individual', info = {}, levelName, env } = options;

  const existing = await findApplicant(externalUserId, env);
  if (existing) {
    console.log(`[Applicant] 已存在: ${existing.id} (userId=${externalUserId})，跳过创建`);
    return { created: false, applicant: existing };
  }

  const defaultKycLevel = type === 'company' ? kycLevelCompany : kycLevelIndividual;
  const resolvedLevel   = levelName || defaultKycLevel;

  const body = { externalUserId };
  if (type !== 'individual') body.type = type;
  if (Object.keys(info).length > 0) body.info = info;

  const created = await sumsubPost(
    `/resources/applicants?levelName=${strictEncode(resolvedLevel)}`,
    body,
    env
  );
  console.log(`[Applicant] 创建成功: ${created.id} (type=${type}, level=${resolvedLevel})`);

  // 登记为「待确认」状态，等待 Sumsub Webhook 依次确认创建完成 + 审核通过后，
  // Registers as "pending confirmation" status; after the Sumsub Webhook sequentially confirms creation and approval,
  // 由 applicant-persistence-service.js 写入数据库（仅本系统创建的 Applicant 会被追踪，
  // applicant-persistence-service.js writes it to the database (only Applicants created by this system are tracked,
  // 见 applicant-review-store.js；数据库层完全旁路，不影响本函数的返回值/异常行为）
  // see applicant-review-store.js; the database layer is entirely bypassed and does not affect this function's return value/exception behavior)
  try {
    reviewStore.set(created.id, {
      externalUserId  : externalUserId,
      type,
      info,
      levelName       : resolvedLevel,
      env             : resolveEnv(env).key,
      createdConfirmed: false,
      approved        : false,
    });
  } catch (_) { /* 静默忽略，不影响 Applicant 创建结果 / silently ignore, does not affect the Applicant creation result */ }

  return { created: true, applicant: created };
}

module.exports = {
  getApplicant,
  findApplicant,
  getOrCreateApplicant,
};
