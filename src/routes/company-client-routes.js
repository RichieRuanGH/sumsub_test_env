'use strict';
/**
 * 本公司客户管理 + 出金自动化监控路由（出金 Travel Rule 自动化场景1）
 * Company client management + outbound automation monitoring routes (outbound Travel Rule automation scenario 1)
 * 路由前缀：/api/company-clients（挂载于 index.js）
 * Route prefix: /api/company-clients (mounted in index.js)
 *
 * 独立模块：只依赖 services/company-client-service.js、services/automation-event-persistence-service.js，
 * 不改动、不依赖任何现有 /api/tr、/api/fireblocks、/api/wallet 路由或业务逻辑。
 * Standalone module: only depends on services/company-client-service.js and
 * services/automation-event-persistence-service.js — does not modify or depend on any existing
 * /api/tr, /api/fireblocks, /api/wallet routes or business logic.
 */
const express = require('express');
const companyClientService  = require('../services/company-client-service');
const automationEventPersist = require('../services/automation-event-persistence-service');
const trService = require('../services/travel-rule-service');

const router = express.Router();

function wrap(fn) {
  return async (req, res) => {
    try {
      res.json({ success: true, data: await fn(req) });
    } catch (e) {
      const err = e?.response?.data || e.message;
      console.error('[Company Client Route]', err);
      res.status(500).json({ success: false, error: err });
    }
  };
}

// GET /api/company-clients/automation-events — 自动化事件监控列表（放在 /:id 之前，避免被误路由匹配为 id）
// GET /api/company-clients/automation-events — automation event monitoring list (placed before /:id to avoid being mis-matched as an id)
// query: matchStatus? trOutcome? companyClientId? limit?
router.get('/automation-events', wrap(async req => {
  const { matchStatus, trOutcome, companyClientId, limit } = req.query;
  return automationEventPersist.list({ matchStatus, trOutcome, companyClientId, limit });
}));

// POST /api/company-clients/websdk-link — 生成外部 WebSDK 链接（Permalink，本公司客户管理的附加步骤）
// POST /api/company-clients/websdk-link — generates an external WebSDK link (Permalink, an extra step after company client management)
// 放在 /:id 之前，避免被误路由匹配为 id（虽然本身是 POST，与 GET /:id 方法不同不会冲突，仍按惯例统一放前面）
// Placed before /:id to avoid being mis-matched as an id (though as a POST it wouldn't actually
// conflict with GET /:id's different method, kept up front by convention regardless)
// body: { userId（本系统 externalUserId）, levelName, ttlInSecs? }
router.post('/websdk-link', wrap(async req => {
  const { userId, levelName, ttlInSecs, env } = req.body;
  if (!userId)    throw new Error('userId is required');
  if (!levelName) throw new Error('levelName is required');
  return trService.generateSdkPermalink({ userId, levelName, ttlInSecs }, env);
}));

// POST /api/company-clients — 创建本公司客户 + 调 Sumsub 创建企业 applicant（步骤1/2）
// POST /api/company-clients — creates a company client + calls Sumsub to create the company applicant (steps 1/2)
// body: { externalUserId, fireblocksWorkspaceId, notifyEmail?, env?, levelName?,
//         nameType?, fullName, fullNameEn?, addressCountry, ceo:{firstName,firstNameEn?,lastName,lastNameEn?,nameType?}, residenceCountry }
router.post('/', wrap(async req => companyClientService.createClient(req.body)));

// GET /api/company-clients — 客户列表（管理面板 + 监控页下拉框用）
// GET /api/company-clients — client list (used by the management panel + monitoring page dropdown)
// query: env? status? limit?
router.get('/', wrap(async req => companyClientService.listClients(req.query)));

// GET /api/company-clients/:id — 客户详情
// GET /api/company-clients/:id — client detail
router.get('/:id', wrap(async req => companyClientService.getClient(req.params.id)));

// POST /api/company-clients/:id/refresh-kyb — 手动刷新 KYB 状态（直接查 Sumsub，不等 webhook）
// POST /api/company-clients/:id/refresh-kyb — manually refreshes KYB status (queries Sumsub directly, doesn't wait for the webhook)
// body: { env? }
router.post('/:id/refresh-kyb', wrap(async req => companyClientService.refreshKybStatus(req.params.id, req.body?.env)));

// PATCH /api/company-clients/:id — 修改 notifyEmail / status / fireblocksWorkspaceId
// PATCH /api/company-clients/:id — updates notifyEmail / status / fireblocksWorkspaceId
router.patch('/:id', wrap(async req => companyClientService.updateClient(req.params.id, req.body)));

// POST /api/company-clients/:id/vaults — 绑定 Vault/地址 + 触发 Sumsub payments 关联（步骤3"手动添加 payment"）
// POST /api/company-clients/:id/vaults — binds a Vault/address + triggers the Sumsub payments link (step 3 "manually add payment")
// body: { vaultAccountId?, address?, assetId?, currencyCode?, cryptoChain?, externalId?, env? }
router.post('/:id/vaults', wrap(async req => companyClientService.addVaultBinding(req.params.id, req.body)));

// GET /api/company-clients/:id/vaults — 绑定列表
// GET /api/company-clients/:id/vaults — binding list
router.get('/:id/vaults', wrap(async req => companyClientService.listVaultBindings(req.params.id)));

// DELETE /api/company-clients/:id/vaults/:vaultId — 解绑
// DELETE /api/company-clients/:id/vaults/:vaultId — removes a binding
router.delete('/:id/vaults/:vaultId', wrap(async req => {
  await companyClientService.deleteVaultBinding(req.params.id, req.params.vaultId);
  return { deleted: true };
}));

module.exports = router;
