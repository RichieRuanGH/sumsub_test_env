'use strict';
/**
 * 待确认 Applicant 映射表（进程内存存储）。
 *
 * 仅追踪「本系统自己新创建」的 Applicant（由 applicant-service.js 在
 * getOrCreateApplicant() 的 created===true 分支写入），不追踪复用的已有 Applicant。
 *
 * key: sumsubApplicantId
 * value: {
 *   externalUserId, type, info, levelName, env,
 *   createdConfirmed: bool,  // 收到 Sumsub applicantCreated Webhook
 *   approved: bool,          // 收到 Sumsub applicantReviewed Webhook 且 reviewAnswer===GREEN
 * }
 *
 * 两个条件都为 true 时，由 applicant-persistence-service.js 写入数据库后清除该条目。
 */
const store = new Map();
module.exports = store;
