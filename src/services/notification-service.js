'use strict';
/**
 * 邮件通知服务。
 * Email notification service.
 *
 * 实际发信逻辑已抽取到 modules/src/notification（可独立发布为 npm 包，纯 config 驱动、不依赖
 * 数据库）。本文件在其之上叠加一层"运行时按模式/投递方式切换凭证"——用三组静态配置（Mailtrap 测试 /
 * 真实投递-SMTP / 真实投递-Graph）各实例化一个 NotificationModule，每次发信前用
 * mail-settings-service.js 查当前模式（+ 真实模式下的投递方式），挑对应实例转发。这与
 * sumsub-client.js 在静态双环境凭证之上叠加动态多租户凭证层是同一种设计模式——模块本身保持简单的
 * "给定 config 就能发信"，多态选择放在项目层。
 *
 * The actual send logic now lives in modules/src/notification (publishable as a standalone npm
 * package, purely config-driven with no database dependency). This file layers "runtime credential
 * switching by mode / delivery method" on top of it — three NotificationModule instances are built
 * from three static config sets (Mailtrap test / real-SMTP / real-Graph), and
 * mail-settings-service.js's current mode (+ delivery method when mode is 'real') is read before
 * every send to pick which one to forward to. This mirrors the same design pattern sumsub-client.js
 * uses to layer a dynamic multi-tenant credential layer on top of the static two-environment
 * credentials — the module itself stays a simple "given a config, it can send", with the
 * mode-based selection living at the project layer.
 */
const { NotificationModule } = require('../../modules');
const config = require('../config');
const mailSettings = require('./mail-settings-service');

const { service: mailtrapModule } = NotificationModule.forRoot({
  host: config.mail.host,
  port: config.mail.port,
  user: config.mail.user,
  pass: config.mail.pass,
  fromName: config.mail.fromName,
  fromAddress: config.mail.fromAddress,
  appBaseUrl: config.app.baseUrl,
  sdkTtlSecs: config.sumsub.sdkTtlSecs,
});

// 真实模式下 smtp/graph 各建一个实例，发信前按 mail-settings-service 里的运行时开关（Travel Rule
// 页面顶部新增的下拉框）挑一个转发——不再由 REAL_MAIL_TRANSPORT 在启动时固定死，好处同 mode 的
// mailtrap/real 切换：不用改 .env、不用重启进程。REAL_MAIL_TRANSPORT 仍保留作为数据库不可用时的
// 兜底默认值（见 config.js 里 realTransport 的注释）。
// Two instances are built for real mode — smtp and graph — and one is picked per send based on the
// runtime toggle in mail-settings-service.js (the new dropdown at the top of the Travel Rule page).
// No longer fixed at startup by REAL_MAIL_TRANSPORT, same benefit as the mailtrap/real mode switch:
// no .env edit, no process restart. REAL_MAIL_TRANSPORT still serves as the fallback default when
// the database is unavailable (see the comment on realTransport in config.js).
const { service: realSmtpModule } = NotificationModule.forRoot({
  transport: 'smtp',
  host: config.mail.realHost,
  port: config.mail.realPort,
  secure: config.mail.realSecure,
  user: config.mail.realUser,
  pass: config.mail.realPass,
  fromName: config.mail.realFromName,
  fromAddress: config.mail.realFromAddress,
  appBaseUrl: config.app.baseUrl,
  sdkTtlSecs: config.sumsub.sdkTtlSecs,
});

const { service: realGraphModule } = NotificationModule.forRoot({
  transport: 'graph',
  fromName: config.mail.realFromName,
  fromAddress: config.mail.realFromAddress,
  graphTenantId: config.mail.graphTenantId,
  graphClientId: config.mail.graphClientId,
  graphClientSecret: config.mail.graphClientSecret,
  graphSenderMailbox: config.mail.graphSenderMailbox,
  appBaseUrl: config.app.baseUrl,
  sdkTtlSecs: config.sumsub.sdkTtlSecs,
});

/** 按当前邮件模式（+ 真实模式下的投递方式）选实例；未配置时 isConfigured() 会是 false，
 *  对应模块自身的"未配置,跳过发送"日志会自然触发，这里不做额外的静默回退——开关既然显式切到了
 *  「真实模式」/某种投递方式，静默改投别处同样是不符合预期的行为，不如照实跳过并留下明确日志，
 *  让运营发现"没配置"这件事本身。 */
/** Picks the instance for the current mail mode (+ delivery method when mode is 'real'); when
 *  unconfigured, isConfigured() will be false and that module's own "not configured, skipping send"
 *  log fires naturally — no silent fallback here either: once the toggle has been explicitly flipped
 *  to "real mode" / a given delivery method, silently redirecting elsewhere would be just as
 *  unexpected as not sending — better to skip as-designed and leave a clear log so an operator
 *  notices "not configured" as its own issue. */
async function pickModule() {
  const mode = await mailSettings.getMode();
  if (mode !== 'real') return mailtrapModule;
  const transport = await mailSettings.getRealTransport();
  return transport === 'graph' ? realGraphModule : realSmtpModule;
}

/** 人类可读的当前邮件投递模式描述，供 Level 配置页的测试邮件展示——跟 pickModule() 用的是
 *  同一次查询结果，确保测试邮件里显示的模式就是真正拿去发这封信的那个模式，不会两边不一致 */
/** Human-readable description of the currently active mail delivery mode, shown in the Level Config
 *  page's test email — reads the exact same query result pickModule() uses, so the mode displayed in
 *  the test email always matches the mode that actually delivered it */
async function describeMailMode() {
  const mode = await mailSettings.getMode();
  if (mode !== 'real') return 'Mailtrap (test/sandbox)';
  const transport = await mailSettings.getRealTransport();
  return transport === 'graph' ? 'Real — Microsoft Graph' : 'Real — SMTP';
}

module.exports = {
  sendOutboundManualEmail: async (...args) => (await pickModule()).sendOutboundManualEmail(...args),
  sendTransactionEmail: async (...args) => (await pickModule()).sendTransactionEmail(...args),
  sendAutomationOutcomeEmail: async (...args) => (await pickModule()).sendAutomationOutcomeEmail(...args),
  sendWalletVerificationEmail: async (...args) => (await pickModule()).sendWalletVerificationEmail(...args),
  sendCounterpartyConfirmEmail: async (...args) => (await pickModule()).sendCounterpartyConfirmEmail(...args),
  sendUnwhitelistedSenderEmail: async (...args) => (await pickModule()).sendUnwhitelistedSenderEmail(...args),
  sendWhitelistAutoFilledEmail: async (...args) => (await pickModule()).sendWhitelistAutoFilledEmail(...args),
  sendConflictResolvedEmail: async (...args) => (await pickModule()).sendConflictResolvedEmail(...args),
  sendVaultUnboundAlertEmail: async (...args) => (await pickModule()).sendVaultUnboundAlertEmail(...args),
  sendTrCompletionEmail: async (...args) => (await pickModule()).sendTrCompletionEmail(...args),
  sendTrApplicationCreatedEmail: async (...args) => (await pickModule()).sendTrApplicationCreatedEmail(...args),
  sendTrApplicationApprovedEmail: async (...args) => (await pickModule()).sendTrApplicationApprovedEmail(...args),
  sendTrApplicationOnHoldEmail: async (...args) => (await pickModule()).sendTrApplicationOnHoldEmail(...args),
  sendTrAwaitingUserEmail: async (...args) => (await pickModule()).sendTrAwaitingUserEmail(...args),
  sendTrApplicationRejectedEmail: async (...args) => (await pickModule()).sendTrApplicationRejectedEmail(...args),
  sendTrSubmissionFailedEmail: async (...args) => (await pickModule()).sendTrSubmissionFailedEmail(...args),
  sendTrApplicationCancelledEmail: async (...args) => (await pickModule()).sendTrApplicationCancelledEmail(...args),
  sendTrInboundPrecheckReleasedEmail: async (...args) => (await pickModule()).sendTrInboundPrecheckReleasedEmail(...args),
  sendTrInboundPrecheckComplianceReviewEmail: async (...args) => (await pickModule()).sendTrInboundPrecheckComplianceReviewEmail(...args),
  sendLevelSettingsTestEmail: async ({ toEmail, kycLevelIndividual, kycLevelCompany, trLevelNames }) => {
    const mailModeLabel = await describeMailMode();
    return (await pickModule()).sendLevelSettingsTestEmail({ toEmail, kycLevelIndividual, kycLevelCompany, trLevelNames, mailModeLabel });
  },
};
