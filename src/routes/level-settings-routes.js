'use strict';
/**
 * Sumsub Applicant/Travel Rule level 运行时配置路由。
 * 路由前缀：/api/level-settings（挂载于 index.js）
 *
 * Sumsub Applicant/Travel Rule level runtime configuration routes.
 * Route prefix: /api/level-settings (mounted in index.js)
 */
const express = require('express');
const levelSettings = require('../services/level-settings-service');
const notify = require('../services/notification-service');

const router = express.Router();

// GET /api/level-settings — 当前的 kycLevelIndividual / kycLevelCompany / trLevelNames / completionNotifyEmail
// GET /api/level-settings — current kycLevelIndividual / kycLevelCompany / trLevelNames / completionNotifyEmail
router.get('/', async (req, res) => {
  try {
    const [kycLevelIndividual, kycLevelCompany, trLevelNames, completionNotifyEmail] = await Promise.all([
      levelSettings.getKycLevelIndividual(),
      levelSettings.getKycLevelCompany(),
      levelSettings.getTrLevelNames(),
      levelSettings.getCompletionNotifyEmail(),
    ]);
    res.json({ success: true, data: { kycLevelIndividual, kycLevelCompany, trLevelNames, completionNotifyEmail } });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// PUT /api/level-settings — 保存四项配置
// body: { kycLevelIndividual, kycLevelCompany, trLevelNames: string(逗号分隔) | string[], completionNotifyEmail? }
// PUT /api/level-settings — saves all four settings
// body: { kycLevelIndividual, kycLevelCompany, trLevelNames: string(comma-separated) | string[], completionNotifyEmail? }
router.put('/', async (req, res) => {
  try {
    const data = await levelSettings.updateSettings(req.body || {});
    res.json({ success: true, data });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// POST /api/level-settings/test-email — 向指定邮箱发一封测试邮件，验证"这个邮箱能收到信"+
// "当前生效的是哪种邮件投递模式"。故意接收表单里当前输入的 email（不一定已保存），而不是读
// completionNotifyEmail 已保存的值——目的就是让运营在正式保存前先测一次未保存的新地址；
// kycLevelIndividual/kycLevelCompany/trLevelNames 三项则读当前已保存的真实生效值（这些字段不
// 存在"输入了但没保存"的测试场景，展示的应该是系统实际在用的配置）。
// POST /api/level-settings/test-email — sends a test email to the given address, confirming both
// "this mailbox can receive mail" and "which mail delivery mode is currently active." Deliberately
// takes the email currently typed into the form (not necessarily saved yet) rather than reading the
// already-saved completionNotifyEmail — the point is letting an operator test an unsaved new address
// before committing it; kycLevelIndividual/kycLevelCompany/trLevelNames are read from the currently
// saved, actually-effective values instead (there's no "typed but unsaved" test scenario for those —
// what's shown should be what the system is really using).
// body: { email }
router.post('/test-email', async (req, res) => {
  try {
    const email = (req.body?.email || '').trim();
    if (!email) return res.status(400).json({ success: false, error: 'email is required' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: `invalid email format: "${email}"` });
    }
    const [kycLevelIndividual, kycLevelCompany, trLevelNames] = await Promise.all([
      levelSettings.getKycLevelIndividual(),
      levelSettings.getKycLevelCompany(),
      levelSettings.getTrLevelNames(),
    ]);
    // sendLevelSettingsTestEmail() 在当前邮件模式未配置凭证时返回 null（宿主 NotificationModule
    // 的 isConfigured() 为 false，只 console.warn 静默跳过）——被动通知邮件这样处理没问题，但这是
    // 操作员主动点的"测试"按钮，静默成功会误导操作员以为真的发出去了，这里必须显式报错
    // sendLevelSettingsTestEmail() returns null when the currently active mail mode has no
    // credentials configured (the host NotificationModule's isConfigured() is false, which only
    // console.warns and silently skips) — fine for passive notification emails, but this is an
    // operator-triggered "test" button; silently succeeding would mislead the operator into thinking
    // it was actually sent, so this must surface as an explicit error
    const mailInfo = await notify.sendLevelSettingsTestEmail({ toEmail: email, kycLevelIndividual, kycLevelCompany, trLevelNames });
    if (!mailInfo) {
      return res.status(400).json({ success: false, error: 'Mail is not configured for the currently active delivery mode — check "邮件模式" settings first' });
    }
    res.json({ success: true, data: { sentTo: email } });
  } catch (e) {
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

module.exports = router;
