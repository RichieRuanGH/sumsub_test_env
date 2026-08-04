'use strict';
/**
 * 邮件通知服务。
 * Email notification service.
 *
 * 实际逻辑已抽取到 modules/src/notification（可独立发布为 npm 包），本文件只是把项目
 * 的邮件/应用配置接入该模块，并保留旧的函数式 API 以免改动调用方。
 * The actual logic now lives in modules/src/notification (publishable as a standalone npm
 * package). This file just wires the project's mail/app config into that module and keeps the
 * old functional API so callers don't need to change.
 */
const { NotificationModule } = require('../../modules');
const config = require('../config');

const { service: notificationModule } = NotificationModule.forRoot({
  host: config.mail.host,
  port: config.mail.port,
  user: config.mail.user,
  pass: config.mail.pass,
  fromName: config.mail.fromName,
  fromAddress: config.mail.fromAddress,
  appBaseUrl: config.app.baseUrl,
  sdkTtlSecs: config.sumsub.sdkTtlSecs,
});

module.exports = {
  sendOutboundManualEmail: (...args) => notificationModule.sendOutboundManualEmail(...args),
  sendTransactionEmail: (...args) => notificationModule.sendTransactionEmail(...args),
  sendAutomationOutcomeEmail: (...args) => notificationModule.sendAutomationOutcomeEmail(...args),
  sendWalletVerificationEmail: (...args) => notificationModule.sendWalletVerificationEmail(...args),
};
