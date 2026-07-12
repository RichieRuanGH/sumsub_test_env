'use strict';
/**
 * 待确认 Applicant 映射表（进程内存存储）。
 * Pending-confirmation Applicant map (in-process in-memory store).
 *
 * 仅追踪「本系统自己新创建」的 Applicant（由 applicant-service.js 在
 * Only tracks Applicants "newly created by this system itself" (written by applicant-service.js in
 * getOrCreateApplicant() 的 created===true 分支写入），不追踪复用的已有 Applicant。
 * the created===true branch of getOrCreateApplicant()); does not track reused existing Applicants.
 *
 * key: sumsubApplicantId
 * value: {
 *   externalUserId, type, info, levelName, env,
 *   createdConfirmed: bool,  // 收到 Sumsub applicantCreated Webhook
 *   createdConfirmed: bool,  // Sumsub applicantCreated webhook received
 *   approved: bool,          // 收到 Sumsub applicantReviewed Webhook 且 reviewAnswer===GREEN
 *   approved: bool,          // Sumsub applicantReviewed webhook received and reviewAnswer===GREEN
 * }
 *
 * 两个条件都为 true 时，由 applicant-persistence-service.js 写入数据库后清除该条目。
 * When both conditions are true, applicant-persistence-service.js writes to the database and then clears this entry.
 */
const store = new Map();
module.exports = store;
