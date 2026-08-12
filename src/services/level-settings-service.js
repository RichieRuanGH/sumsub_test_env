'use strict';
/**
 * Sumsub Applicant/Travel Rule level 运行时配置（app_level_settings 单行表）：
 * kycLevelIndividual / kycLevelCompany（创建 Applicant 时按客户类型使用的 KYC/KYB level）+
 * trLevelNames（Travel Rule WebSDK level 候选列表，逗号分隔，第一项即当前生效默认值——见
 * docker/init_level_settings.sql 的注释，这两个概念已按用户要求合并成一份数据）+
 * completionNotifyEmail（出金 Travel Rule「完成通知」邮箱，见
 * docker/init_level_settings_completion_email.sql / tr-completion-notify-service.js）。
 *
 * 此前前三项只能在 .env 里改（KYC_LEVEL_INDIVIDUAL / KYC_LEVEL_COMPANY / TR_LEVEL_NAME(S)），
 * 改完要重启进程才生效；现在做成跟 mail-settings-service.js 一样的运行时开关，供 Travel Rule 页面
 * 「Level 配置」页读写，系统里所有原先读 config.sumsub.kycLevelIndividual/kycLevelCompany/
 * trLevelName/levelNames 的地方都已改为调用本模块，不再依赖 .env/config.js 里的值。
 * completionNotifyEmail 是全新概念，没有对应的 .env/config.js 字段，未配置时为空字符串
 * （调用方据此跳过发送，不是异常情况）。
 *
 * config.sumsub 里的同名字段仍然保留——只作为数据库不可用/查询失败时的兜底默认值（与
 * mail-settings-service.js 遇到同样情况时回退 'mailtrap' 的约定一致），本身不再被业务逻辑直接读取。
 *
 * Runtime configuration for Sumsub Applicant/Travel Rule levels (backed by the single-row
 * app_level_settings table): kycLevelIndividual / kycLevelCompany (the KYC/KYB level used by
 * customer type when creating an Applicant) + trLevelNames (the Travel Rule WebSDK level candidate
 * list, comma-separated, whose first entry is the currently effective default — see the comment on
 * docker/init_level_settings.sql; these two concepts were merged into one piece of data per the
 * user's request) + completionNotifyEmail (the outbound Travel Rule "completion notification"
 * mailbox, see docker/init_level_settings_completion_email.sql / tr-completion-notify-service.js).
 *
 * Previously the first three could only be changed in .env (KYC_LEVEL_INDIVIDUAL /
 * KYC_LEVEL_COMPANY / TR_LEVEL_NAME(S)) and required a process restart to take effect; now they're a
 * runtime toggle like mail-settings-service.js, read/written by the Travel Rule page's "Level Config"
 * page — every place in the system that used to read config.sumsub.kycLevelIndividual/
 * kycLevelCompany/trLevelName/levelNames has been switched to call this module instead, no longer
 * depending on the values in .env/config.js. completionNotifyEmail is an entirely new concept with no
 * corresponding .env/config.js field — empty when unconfigured (callers treat that as "skip sending",
 * not an error condition).
 *
 * The same-named fields on config.sumsub are still kept — only as the fallback default when the
 * database is unavailable/a query fails (the same convention mail-settings-service.js uses, falling
 * back to 'mailtrap' in that situation) — they are no longer read directly by business logic.
 */
const dbClient = require('./db-client');
const config = require('../config');

// 内存缓存，写操作后失效——同一进程内高频调用（每次 Applicant/WebSDK 提交都要读）不必每次都查库
// In-memory cache, invalidated on write — avoids a DB round trip on every single call within the
// same process (every Applicant/WebSDK submission needs to read this)
let cached = null;

function parseLevelNames(raw) {
  return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
}

async function loadRow() {
  if (cached) return cached;
  if (!dbClient.isConfigured()) {
    cached = {
      kycLevelIndividual: config.sumsub.kycLevelIndividual,
      kycLevelCompany: config.sumsub.kycLevelCompany,
      trLevelNames: config.sumsub.levelNames,
      completionNotifyEmail: '',
    };
    return cached;
  }
  try {
    const result = await dbClient.query(
      `SELECT kyc_level_individual, kyc_level_company, tr_level_names, completion_notify_email FROM app_level_settings WHERE id = 1`
    );
    const row = result.rows[0];
    if (!row) throw new Error('app_level_settings 没有种子行');
    cached = {
      kycLevelIndividual: row.kyc_level_individual || config.sumsub.kycLevelIndividual,
      kycLevelCompany: row.kyc_level_company || config.sumsub.kycLevelCompany,
      trLevelNames: parseLevelNames(row.tr_level_names) || config.sumsub.levelNames,
      completionNotifyEmail: row.completion_notify_email || '',
    };
    return cached;
  } catch (e) {
    console.warn('[Level Settings] 查询失败，回退 config.sumsub 默认值:', e.message);
    return {
      kycLevelIndividual: config.sumsub.kycLevelIndividual,
      kycLevelCompany: config.sumsub.kycLevelCompany,
      trLevelNames: config.sumsub.levelNames,
      completionNotifyEmail: '',
    };
  }
}

async function getKycLevelIndividual() {
  return (await loadRow()).kycLevelIndividual;
}

async function getKycLevelCompany() {
  return (await loadRow()).kycLevelCompany;
}

/** 按 applicant 类型直接取对应的 KYC/KYB level,省得调用方自己再判一次三元表达式 */
/** Returns the KYC/KYB level for the given applicant type directly, so callers don't need their own ternary */
async function getKycLevelByType(type) {
  const row = await loadRow();
  return type === 'company' ? row.kycLevelCompany : row.kycLevelIndividual;
}

/** 候选列表（逗号分隔展开后的数组），供下拉框展示全部选项 */
/** The candidate list (expanded from the comma-separated string into an array), for populating dropdown options */
async function getTrLevelNames() {
  return (await loadRow()).trLevelNames;
}

/** 列表第一项，即当前生效的默认 Travel Rule WebSDK level */
/** The list's first entry — the currently effective default Travel Rule WebSDK level */
async function getTrLevelName() {
  const names = await getTrLevelNames();
  return names[0] || config.sumsub.trLevelName;
}

/** 出金 Travel Rule「完成通知」邮箱；未配置返回空字符串，调用方据此跳过发送 */
/** The outbound Travel Rule "completion notification" mailbox; returns an empty string when
 *  unconfigured, callers treat that as "skip sending" */
async function getCompletionNotifyEmail() {
  return (await loadRow()).completionNotifyEmail;
}

async function updateSettings({ kycLevelIndividual, kycLevelCompany, trLevelNames, completionNotifyEmail }) {
  if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法保存 Level 配置');
  if (!kycLevelIndividual?.trim()) throw new Error('kycLevelIndividual 不能为空');
  if (!kycLevelCompany?.trim())    throw new Error('kycLevelCompany 不能为空');
  const namesArr = Array.isArray(trLevelNames) ? trLevelNames : parseLevelNames(trLevelNames);
  if (!namesArr.length) throw new Error('trLevelNames 至少需要一项');
  // completionNotifyEmail 可为空（清空即代表"不发送"），非空时做一次基础格式校验，避免明显拼错的
  // 地址存进去、要等真正发信失败才发现
  // completionNotifyEmail may be empty (clearing it means "don't send"); when non-empty, a basic
  // format check catches an obviously-mistyped address before it gets stored, rather than only
  // discovering the problem when a real send later fails
  const email = (completionNotifyEmail || '').trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error(`completionNotifyEmail 格式不正确: "${email}"`);
  }

  const namesStr = namesArr.join(',');
  await dbClient.query(
    `INSERT INTO app_level_settings (id, kyc_level_individual, kyc_level_company, tr_level_names, completion_notify_email, updated_at)
     VALUES (1, $1, $2, $3, $4, NOW())
     ON CONFLICT (id) DO UPDATE SET
       kyc_level_individual    = EXCLUDED.kyc_level_individual,
       kyc_level_company       = EXCLUDED.kyc_level_company,
       tr_level_names          = EXCLUDED.tr_level_names,
       completion_notify_email = EXCLUDED.completion_notify_email,
       updated_at              = NOW()`,
    [kycLevelIndividual.trim(), kycLevelCompany.trim(), namesStr, email || null]
  );
  cached = {
    kycLevelIndividual: kycLevelIndividual.trim(),
    kycLevelCompany: kycLevelCompany.trim(),
    trLevelNames: namesArr,
    completionNotifyEmail: email,
  };
  console.log(`[Level Settings] 已更新: individual="${cached.kycLevelIndividual}", company="${cached.kycLevelCompany}", trLevelNames="${namesStr}", completionNotifyEmail="${email || '(未配置)'}"`);
  return cached;
}

module.exports = {
  getKycLevelIndividual,
  getKycLevelCompany,
  getKycLevelByType,
  getTrLevelNames,
  getTrLevelName,
  getCompletionNotifyEmail,
  updateSettings,
};
