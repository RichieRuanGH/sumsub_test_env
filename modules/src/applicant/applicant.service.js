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
   *
   * info vs fixedInfo：两者是 Sumsub "Create an applicant" 接口(POST /resources/applicants?levelName=)
   * 并列的两个可选 body 字段,官方文档对企业(KYB)类型给出的示例用的是 fixedInfo.companyInfo.*
   * （companyName/registrationNumber/country），个人(KYC)类型常见示例用的是顶层 info.*
   * （firstName/lastName 等）——调用方按 applicant 类型传其中一个或两个都传，本方法原样透传，
   * 不做二选一的假设。
   * info vs fixedInfo: these are two parallel, independent optional body fields on Sumsub's "Create
   * an applicant" endpoint (POST /resources/applicants?levelName=). The official doc's example for
   * company (KYB) type uses fixedInfo.companyInfo.* (companyName/registrationNumber/country), while
   * the common individual (KYC) type example uses top-level info.* (firstName/lastName, etc.) —
   * callers pass whichever applies to their applicant type, either or both; this method passes them
   * through as-is with no either/or assumption.
   */
  async createApplicant(externalUserId, options = {}, envName) {
    const { type = 'individual', info = {}, fixedInfo = {}, levelName } = options;
    const defaultLevel = type === 'company' ? this.kycLevelCompany : this.kycLevelIndividual;
    const resolvedLevel = levelName || defaultLevel;

    const body = { externalUserId };
    if (type !== 'individual') body.type = type;
    if (Object.keys(info).length > 0) body.info = info;
    if (Object.keys(fixedInfo).length > 0) body.fixedInfo = fixedInfo;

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
    const { type = 'individual', info = {}, fixedInfo = {}, levelName } = options;
    const existing = await this.findApplicant(externalUserId, envName);
    if (existing) {
      console.log(`[ApplicantModule] 已存在: ${existing.id} (userId=${externalUserId}),跳过创建`);
      return { created: false, applicant: existing, type, levelName };
    }
    const resolvedLevel = levelName || (type === 'company' ? this.kycLevelCompany : this.kycLevelIndividual);
    const applicant = await this.createApplicant(externalUserId, { type, info, fixedInfo, levelName: resolvedLevel }, envName);
    return { created: true, applicant, type, levelName: resolvedLevel };
  }

  /**
   * "导入"一个已经在别处完成验证的 applicant——一次性提交公司/个人信息 + 预先完成的审核结果
   * （POST /resources/applicants/-/ingestCompleted?levelName=），Sumsub 不会重新发起任何验证
   * 流程，客户无需进行任何操作。levelName 必须是与 fixedInfo/info 所属申请人类型匹配的 level
   * （例如企业信息必须配企业(KYB)专用的 level，不能用个人 KYC level——官方文档明确要求，见
   * Import applicant from archive 文档）。reviewAnswer 固定为 GREEN、reviewStatus 固定为
   * completed——这个方法语义就是"直接标记为已通过"，不支持导入一条 RED/pending 的记录
   * （那种场景直接用 createApplicant() 走正常审核流程即可）。
   *
   * Imports an applicant that has already completed verification elsewhere — submits the
   * company/individual info + a pre-completed review result in one call (POST
   * /resources/applicants/-/ingestCompleted?levelName=). Sumsub does not re-trigger any
   * verification flow and the client doesn't need to do anything. levelName must match the type of
   * applicant the fixedInfo/info belongs to (e.g. company info requires a company (KYB)-specific
   * level, not an individual KYC level — explicitly required by the official docs, see the Import
   * applicant from archive doc). reviewAnswer is fixed to GREEN and reviewStatus to completed — this
   * method's whole purpose is "mark as already passed"; it does not support importing a RED/pending
   * record (that scenario should just use createApplicant() and go through normal review).
   */
  async ingestCompletedApplicant(externalUserId, options = {}, envName) {
    const { info = {}, fixedInfo = {}, levelName } = options;
    if (!levelName) throw new Error('levelName is required for ingestCompletedApplicant');

    const now = new Date().toISOString().slice(0, 19).replace('T', ' ') + '+0000';
    const body = {
      externalUserId,
      ...(Object.keys(info).length > 0 ? { info } : {}),
      ...(Object.keys(fixedInfo).length > 0 ? { fixedInfo } : {}),
      review: {
        createDate: now,
        reviewDate: now,
        reviewResult: { reviewAnswer: 'GREEN' },
        reviewStatus: 'completed',
      },
    };

    const service = resolveSumsub(this.sumsub, envName);
    const created = await service.post(
      `/resources/applicants/-/ingestCompleted?levelName=${ApplicantService.strictEncode(levelName)}`,
      body
    );
    console.log(`[ApplicantModule] 免验证导入成功: ${created.id} (level=${levelName})`);
    return created;
  }

  static strictEncode(str) {
    return encodeURIComponent(str).replace(/[()!*']/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  }
}

module.exports = { ApplicantService };
