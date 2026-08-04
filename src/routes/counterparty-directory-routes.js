'use strict';
/**
 * 交易对手地址簿路由
 * Counterparty address book routes
 * 路由前缀：/api/counterparties（挂载于 index.js）
 * Route prefix: /api/counterparties (mounted in index.js)
 *
 * 独立模块：只依赖 services/counterparty-directory-service.js，
 * 不改动、不依赖任何现有 /api/tr、/api/fireblocks、/api/company-clients 路由或业务逻辑。
 * Standalone module: only depends on services/counterparty-directory-service.js — does not
 * modify or depend on any existing /api/tr, /api/fireblocks, /api/company-clients routes or
 * business logic.
 */
const express = require('express');
const directoryService = require('../services/counterparty-directory-service');

const router = express.Router();

function wrap(fn) {
  return async (req, res) => {
    try {
      res.json({ success: true, data: await fn(req) });
    } catch (e) {
      const err = e?.response?.data || e.message;
      console.error('[Counterparty Directory Route]', err);
      res.status(500).json({ success: false, error: err });
    }
  };
}

// POST /api/counterparties — 新增对手方地址簿条目
// POST /api/counterparties — creates a counterparty directory entry
// body: { label?, counterpartyType, counterpartyInfo, walletAddress, currencyCode?, cryptoChain?,
//         vaspInternalId?, fireblocksWorkspaceId?, companyClientId?, env?, notes?,
//         ceo?: { firstName, firstNameEn?, lastName, lastNameEn? }  // 选填，仅 company 类型有意义，nameType 固定为 birthName / optional, only meaningful for company type, nameType fixed to birthName }
router.post('/', wrap(async req => directoryService.createEntry(req.body)));

// GET /api/counterparties — 列表（供各手动表单下拉框加载）
// GET /api/counterparties — list (loaded by the various manual forms' dropdowns)
// query: workspaceId? companyClientId? type? env? q? limit?
router.get('/', wrap(async req => directoryService.listEntries(req.query)));

// GET /api/counterparties/:id — 详情
router.get('/:id', wrap(async req => directoryService.getEntry(req.params.id)));

// PATCH /api/counterparties/:id — 编辑
router.patch('/:id', wrap(async req => directoryService.updateEntry(req.params.id, req.body)));

// DELETE /api/counterparties/:id — 删除
router.delete('/:id', wrap(async req => {
  await directoryService.deleteEntry(req.params.id);
  return { deleted: true };
}));

module.exports = router;
