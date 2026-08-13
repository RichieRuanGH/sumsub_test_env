'use strict';
/**
 * Sumsub Applicant 查找/创建服务（KYC/KYB）。
 * Sumsub Applicant lookup/creation service (KYC/KYB).
 *
 * 纯 Sumsub API 调用逻辑已抽取到 modules/src/applicant（可独立发布为 npm 包，无 reviewStore 依赖）。
 * 本文件只是把项目凭证接入该模块，并保留「登记为待确认状态供 Webhook 异步核实后落库」这一
 * 本系统专属的旁路逻辑（reviewStore 见 applicant-review-store.js）。
 * The pure Sumsub API logic now lives in modules/src/applicant (publishable as a standalone npm
 * package, with no reviewStore dependency). This file just wires the project's credentials into
 * that module and keeps the app-specific side-path logic of "register as pending-confirmation,
 * to be persisted to the DB once the webhook async-confirms it" (see applicant-review-store.js).
 */
const config = require('../config');
const { ApplicantModule } = require('../../modules');
const sumsubClient = require('./sumsub-client');
const reviewStore = require('./applicant-review-store');

const { service: applicantModule } = ApplicantModule.forRoot({
  sumsub: sumsubClient.getRegistry(),
  kycLevelIndividual: config.sumsub.kycLevelIndividual,
  kycLevelCompany: config.sumsub.kycLevelCompany,
});

/**
 * 通过 applicantId 获取 applicant 详情。
 * Fetches applicant details by applicantId.
 */
async function getApplicant(applicantId, envName) {
  return applicantModule.getApplicant(applicantId, envName);
}

/**
 * 通过 externalUserId 查找 applicant，不存在返回 null。
 * Finds an applicant by externalUserId, returning null if it does not exist.
 */
async function findApplicant(externalUserId, envName) {
  return applicantModule.findApplicant(externalUserId, envName);
}

/**
 * 查找或创建 applicant。
 * Finds or creates an applicant.
 * 返回 { created: bool, applicant }
 * Returns { created: bool, applicant }
 *
 * options.type:      'individual'（默认）| 'company'
 * options.info:       applicant 基础信息（个人类型常用，如 firstName/lastName）
 * options.fixedInfo:  applicant 基础信息（企业 KYB 类型官方示例用这个，如 companyInfo.companyName/country）
 * options.levelName: 显式覆盖创建时使用的 level（不传则按 type 自动选择 KYC/KYB level）
 * options.env:        'sandbox' | 'production'（默认 config.sumsub.defaultEnv）
 */
async function getOrCreateApplicant(externalUserId, options = {}) {
  const { env } = options;
  const { created, applicant, type, levelName } = await applicantModule.getOrCreateApplicant(externalUserId, options, env);

  if (created) {
    // 登记为「待确认」状态，等待 Sumsub Webhook 依次确认创建完成 + 审核通过后，
    // Registers as "pending confirmation" status; after the Sumsub Webhook sequentially confirms creation and approval,
    // 由 applicant-persistence-service.js 写入数据库（仅本系统创建的 Applicant 会被追踪，
    // applicant-persistence-service.js writes it to the database (only Applicants created by this system are tracked,
    // 见 applicant-review-store.js；数据库层完全旁路，不影响本函数的返回值/异常行为）
    // see applicant-review-store.js; the database layer is entirely bypassed and does not affect this function's return value/exception behavior)
    try {
      reviewStore.set(applicant.id, {
        externalUserId,
        type,
        info: options.info || {},
        fixedInfo: options.fixedInfo || {},
        levelName,
        env: sumsubClient.resolveEnv(env).key,
        createdConfirmed: false,
        approved: false,
      });
    } catch (_) { /* 静默忽略，不影响 Applicant 创建结果 / silently ignore, does not affect the Applicant creation result */ }
  }

  return { created, applicant };
}

/**
 * "导入"一个已经在别处完成验证的 applicant，直接标记为已通过——不经过 Sumsub 侧任何审核流程，
 * 不需要走 reviewStore「待确认」旁路（既有 getOrCreateApplicant() 那套跟踪 applicantCreated/
 * applicantReviewed webhook 的逻辑是给"新建、待审核"的场景用的；这里落地即是终态，没有什么可等的）。
 * Imports an applicant that has already completed verification elsewhere, marking it as passed
 * immediately — bypasses any Sumsub-side review flow, and doesn't need the reviewStore
 * "pending-confirmation" side path (getOrCreateApplicant()'s applicantCreated/applicantReviewed
 * webhook tracking is for "newly created, awaiting review" scenarios; this one lands in its final
 * state immediately, there's nothing left to wait for).
 *
 * options.fixedInfo: applicant 基础信息（企业 KYB 类型用这个，如 companyInfo.companyName/country）
 * options.info:       applicant 基础信息（个人 KYC 类型用这个）
 * options.levelName:  必填，与 fixedInfo/info 所属申请人类型匹配的 level
 * options.env:         'sandbox' | 'production'（默认 config.sumsub.defaultEnv）
 */
async function ingestCompletedApplicant(externalUserId, options = {}) {
  const { env } = options;
  return applicantModule.ingestCompletedApplicant(externalUserId, options, env);
}

module.exports = {
  getApplicant,
  findApplicant,
  getOrCreateApplicant,
  ingestCompletedApplicant,
};
