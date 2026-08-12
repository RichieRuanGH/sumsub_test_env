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

module.exports = router;
