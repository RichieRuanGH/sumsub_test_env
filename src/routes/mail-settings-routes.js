'use strict';
/**
 * 邮件发送模式路由（Mailtrap 测试 / 真实投递切换 + 真实投递下 SMTP / Graph 切换）
 * Email send-mode routes (Mailtrap test / real-delivery toggle, plus SMTP / Graph toggle within real delivery)
 * 路由前缀：/api/mail-settings（挂载于 index.js）
 * Route prefix: /api/mail-settings (mounted in index.js)
 */
const express = require('express');
const config = require('../config');
const mailSettings = require('../services/mail-settings-service');

const router = express.Router();

// GET /api/mail-settings — 当前模式/投递方式 + mailtrap/smtp/graph 各自是否已配置
//（供前端置灰未配置的选项、渲染"未配置"提示）
// GET /api/mail-settings — current mode/transport + whether mailtrap/smtp/graph are each configured
// (lets the frontend gray out unconfigured options and render the "not configured" hint)
router.get('/', async (req, res) => {
  try {
    const [mode, realTransport] = await Promise.all([mailSettings.getMode(), mailSettings.getRealTransport()]);
    const smtpConfigured = !!(config.mail.realUser && config.mail.realPass);
    const graphConfigured = !!(config.mail.graphTenantId && config.mail.graphClientId && config.mail.graphClientSecret && config.mail.graphSenderMailbox);
    res.json({
      success: true,
      data: {
        mode,
        realTransport,
        mailtrapConfigured: !!(config.mail.user && config.mail.pass),
        smtpConfigured,
        graphConfigured,
        realConfigured: realTransport === 'graph' ? graphConfigured : smtpConfigured,
      },
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// PUT /api/mail-settings — 切换模式   body: { mode: 'mailtrap' | 'real' }
// PUT /api/mail-settings — switches mode   body: { mode: 'mailtrap' | 'real' }
router.put('/', async (req, res) => {
  try {
    const mode = await mailSettings.setMode(req.body.mode);
    res.json({ success: true, data: { mode } });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// PUT /api/mail-settings/real-transport — 切换真实模式下的投递方式   body: { transport: 'smtp' | 'graph' }
// PUT /api/mail-settings/real-transport — switches the delivery method used by real mode   body: { transport: 'smtp' | 'graph' }
router.put('/real-transport', async (req, res) => {
  try {
    const transport = await mailSettings.setRealTransport(req.body.transport);
    res.json({ success: true, data: { realTransport: transport } });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

module.exports = router;
