'use strict';
/**
 * 邮件通知服务。
 * Email notification service.
 *
 * 实际发信逻辑已抽取到 modules/src/notification（可独立发布为 npm 包，纯 config 驱动、不依赖
 * 数据库）。本文件在其之上叠加一层"运行时按模式切换 SMTP 凭证"——用两组静态配置（Mailtrap 测试 /
 * 真实投递）各实例化一个 NotificationModule，每次发信前用 mail-settings-service.js 查当前模式，
 * 挑对应实例转发。这与 sumsub-client.js 在静态双环境凭证之上叠加动态多租户凭证层是同一种设计
 * 模式——模块本身保持简单的"给定 config 就能发信"，多态选择放在项目层。
 *
 * The actual send logic now lives in modules/src/notification (publishable as a standalone npm
 * package, purely config-driven with no database dependency). This file layers "runtime SMTP
 * credential switching by mode" on top of it — two NotificationModule instances are built from two
 * static config sets (Mailtrap test / real delivery), and mail-settings-service.js's current mode
 * is read before every send to pick which one to forward to. This mirrors the same design pattern
 * sumsub-client.js uses to layer a dynamic multi-tenant credential layer on top of the static
 * two-environment credentials — the module itself stays a simple "given a config, it can send",
 * with the mode-based selection living at the project layer.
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

const { service: realModule } = NotificationModule.forRoot({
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

/** 按当前邮件模式选实例；'real' 但未配置真实 SMTP 时 isConfigured() 会是 false，
 *  对应模块自身的"未配置,跳过发送"日志会自然触发，这里不做额外的静默回退到 mailtrap——
 *  开关既然显式切到了「真实模式」，误发到 Mailtrap 测试箱同样是不符合预期的行为，不如
 *  照实跳过并留下明确日志，让运营发现"真实 SMTP 没配置"这件事本身。 */
/** Picks the instance for the current mail mode; when mode is 'real' but the real SMTP isn't
 *  configured, isConfigured() will be false and that module's own "not configured, skipping send"
 *  log fires naturally — no silent fallback to Mailtrap here either: once the toggle has been
 *  explicitly flipped to "real mode", silently misdelivering to the Mailtrap test inbox instead
 *  would be just as unexpected as not sending — better to skip as-designed and leave a clear log
 *  so an operator notices "real SMTP isn't configured" as its own issue. */
async function pickModule() {
  const mode = await mailSettings.getMode();
  return mode === 'real' ? realModule : mailtrapModule;
}

module.exports = {
  sendOutboundManualEmail: async (...args) => (await pickModule()).sendOutboundManualEmail(...args),
  sendTransactionEmail: async (...args) => (await pickModule()).sendTransactionEmail(...args),
  sendAutomationOutcomeEmail: async (...args) => (await pickModule()).sendAutomationOutcomeEmail(...args),
  sendWalletVerificationEmail: async (...args) => (await pickModule()).sendWalletVerificationEmail(...args),
};
