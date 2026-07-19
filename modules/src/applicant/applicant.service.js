'use strict';
/**
 * Sumsub Applicant 查找/创建服务(KYC/KYB)。纯 Sumsub API 封装,无副作用、无内部状态,
 * 可被任意系统直接调用。是否需要在创建后异步追踪 Sumsub 的 applicantCreated /
 * applicantReviewed Webhook 并落库,由调用方自行决定(参见宿主项目 src/services/applicant-service.js
 * 的用法示例)。
 *
 * Sumsub Applicant lookup/creation service (KYC/KYB). A pure Sumsub API wrapper with no side
 * effects and no internal state — directly callable by any system. Whether to asynchronously
 * track Sumsub's applicantCreated / applicantReviewed webhooks after creation and persist to a
 * database is left entirely to the caller (see the usage example in the host project's
 * src/services/applicant-service.js).
 */
const { resolveSumsub } = require('../_shared/resolve-sumsub');

class ApplicantService {
  /**
   * @param {object} config
   * @param {object} config.sumsub - SumsubAuthService 实例,或 SumsubAuthModule.forEnvironments() 的 registry
   * @param {string} [config.kycLevelIndividual] - 个人 Applicant 默认创建 level
   * @param {string} [config.kycLevelCompany]    - 企业 Applicant 默认创建 level
   */
  constructor(config = {}) {
    this.sumsub = config.sumsub;
    this.kycLevelIndividual = config.kycLevelIndividual || 'basic-kyc-level';
    this.kycLevelCompany = config.kycLevelCompany || 'basic-kyb-level';
  }

  /** 通过 applicantId 获取 applicant 详情 / Fetches applicant details by applicantId */
  async getApplicant(applicantId, envName) {
    return resolveSumsub(this.sumsub, envName).get(`/resources/applicants/${applicantId}/one`);
  }

  /** 通过 externalUserId 查找 applicant,不存在返回 null / Finds an applicant by externalUserId, null if not found */
  async findApplicant(externalUserId, envName) {
    try {
      return await resolveSumsub(this.sumsub, envName).get(
        `/resources/applicants/-;externalUserId=${encodeURIComponent(externalUserId)}/one`
      );
    } catch (e) {
      if (e?.response?.status === 404) return null;
      throw e;
    }
  }

  /**
   * 创建 applicant(不检查是否已存在,调用方需自行去重,见 getOrCreateApplicant)
   * Creates an applicant (does not check for existence first; caller should dedupe, see getOrCreateApplicant)
   */
  async createApplicant(externalUserId, options = {}, envName) {
    const { type = 'individual', info = {}, levelName } = options;
    const defaultLevel = type === 'company' ? this.kycLevelCompany : this.kycLevelIndividual;
    const resolvedLevel = levelName || defaultLevel;

    const body = { externalUserId };
    if (type !== 'individual') body.type = type;
    if (Object.keys(info).length > 0) body.info = info;

    const service = resolveSumsub(this.sumsub, envName);
    const created = await service.post(
      `/resources/applicants?levelName=${ApplicantService.strictEncode(resolvedLevel)}`,
      body
    );
    console.log(`[ApplicantModule] 创建成功: ${created.id} (type=${type}, level=${resolvedLevel})`);
    return created;
  }

  /**
   * 查找或创建 applicant。返回 { created: bool, applicant, levelName, type }
   * Finds or creates an applicant. Returns { created: bool, applicant, levelName, type }
   */
  async getOrCreateApplicant(externalUserId, options = {}, envName) {
    const { type = 'individual', info = {}, levelName } = options;
    const existing = await this.findApplicant(externalUserId, envName);
    if (existing) {
      console.log(`[ApplicantModule] 已存在: ${existing.id} (userId=${externalUserId}),跳过创建`);
      return { created: false, applicant: existing, type, levelName };
    }
    const resolvedLevel = levelName || (type === 'company' ? this.kycLevelCompany : this.kycLevelIndividual);
    const applicant = await this.createApplicant(externalUserId, { type, info, levelName: resolvedLevel }, envName);
    return { created: true, applicant, type, levelName: resolvedLevel };
  }

  static strictEncode(str) {
    return encodeURIComponent(str).replace(/[()!*']/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  }
}

module.exports = { ApplicantService };
