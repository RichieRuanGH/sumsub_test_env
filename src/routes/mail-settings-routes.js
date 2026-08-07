'use strict';
/**
 * 邮件发送模式路由（Mailtrap 测试 / 真实投递切换）
 * Email send-mode routes (Mailtrap test / real-delivery toggle)
 * 路由前缀：/api/mail-settings（挂载于 index.js）
 * Route prefix: /api/mail-settings (mounted in index.js)
 */
const express = require('express');
const config = require('../config');
const mailSettings = require('../services/mail-settings-service');

const router = express.Router();

// GET /api/mail-settings — 当前模式 + 两组 SMTP 各自是否已配置（供前端置灰未配置的选项）
// GET /api/mail-settings — current mode + whether each SMTP set is configured (lets the frontend gray out an unconfigured option)
router.get('/', async (req, res) => {
  try {
    const mode = await mailSettings.getMode();
    res.json({
      success: true,
      data: {
        mode,
        mailtrapConfigured: !!(config.mail.user && config.mail.pass),
        realConfigured: !!(config.mail.realUser && config.mail.realPass),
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

module.exports = router;
