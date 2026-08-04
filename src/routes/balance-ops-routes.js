'use strict';
/**
 * Fireblocks ↔ Integral 客户余额上下分路由
 * Fireblocks <-> Integral client balance top-up/withdraw routes
 * 路由前缀：/api/balance-ops（挂载于 index.js）
 * Route prefix: /api/balance-ops (mounted in index.js)
 *
 * 独立模块：只依赖 services/balance-ops-service.js、services/integral-customer-service.js、
 * services/fireblocks-client.js（只读的 vault 列表查询），不改动任何现有路由。
 * Standalone module: only depends on services/balance-ops-service.js,
 * services/integral-customer-service.js, services/fireblocks-client.js (read-only vault listing) —
 * does not modify any existing routes.
 */
const express = require('express');
const balanceOps = require('../services/balance-ops-service');
const integralCustomerService = require('../services/integral-customer-service');
const fbClient = require('../services/fireblocks-client');

const router = express.Router();

function wrap(fn) {
  return async (req, res) => {
    try {
      res.json({ success: true, data: await fn(req) });
    } catch (e) {
      const err = e?.response?.data || e.message;
      console.error('[Balance Ops Route]', err);
      res.status(400).json({ success: false, error: err });
    }
  };
}

// ── 入金审核队列 ──────────────────────────────────────────
// ── Inbound deposit review queue ──────────────────────────────────────────

// GET /api/balance-ops/deposits — 审核队列列表（query: status?）
// GET /api/balance-ops/deposits — review queue list (query: status?)
router.get('/deposits', wrap(async req => balanceOps.listDeposits({ status: req.query.status })));

// POST /api/balance-ops/deposits/:id/approve — 批准：调用 Integral 上账
// POST /api/balance-ops/deposits/:id/approve — approve: calls Integral to credit the balance
router.post('/deposits/:id/approve', wrap(async req => balanceOps.approveDeposit(req.params.id, req.body || {})));

// POST /api/balance-ops/deposits/:id/reject — 拒绝：body: { reason (必填), decidedBy? }
// POST /api/balance-ops/deposits/:id/reject — reject: body: { reason (required), decidedBy? }
router.post('/deposits/:id/reject', wrap(async req => balanceOps.rejectDeposit(req.params.id, req.body || {})));

// ── 出金 vault 选择器（实时查询 Fireblocks，含各资产余额） ─
// ── Withdraw vault picker (live Fireblocks query, includes per-asset balances) ─

// GET /api/balance-ops/vaults — query: workspaceId?
router.get('/vaults', wrap(async req => {
  const workspaceId = req.query.workspaceId || undefined;
  if (!fbClient.isConfigured(workspaceId)) throw new Error('Fireblocks API 未配置');
  return fbClient.listVaultAccounts(workspaceId);
}));

// ── 出金请求 ──────────────────────────────────────────────
// ── Withdraw requests ──────────────────────────────────────────────

// GET /api/balance-ops/withdrawals — query: status?
router.get('/withdrawals', wrap(async req => balanceOps.listWithdrawals({ status: req.query.status })));

// POST /api/balance-ops/withdrawals — 第一步：解析 memo → 客户 + 预览余额，不产生副作用
// body: { workspaceId?, vaultAccountId, assetId, destinationAddress, amount, memo, requestedBy? }
// POST /api/balance-ops/withdrawals — step 1: resolves memo -> customer + previews balance, no side effects
router.post('/withdrawals', wrap(async req => balanceOps.initiateWithdraw(req.body || {})));

// POST /api/balance-ops/withdrawals/:id/confirm — 第二步：确认后建冻结 + 发起 Fireblocks 交易
// body: { confirmedBy? }
// POST /api/balance-ops/withdrawals/:id/confirm — step 2: on confirm, creates the hold + submits the Fireblocks transaction
router.post('/withdrawals/:id/confirm', wrap(async req => balanceOps.confirmWithdraw(req.params.id, req.body || {})));

// POST /api/balance-ops/withdrawals/:id/cancel — 取消（仅 pending_confirm/holding 状态可取消）
// POST /api/balance-ops/withdrawals/:id/cancel — cancel (only pending_confirm/holding status can be cancelled)
router.post('/withdrawals/:id/cancel', wrap(async req => balanceOps.cancelWithdraw(req.params.id)));

// ── Integral 客户映射表（占位） ────────────────────────────
// ── Integral customer mapping table (placeholder) ────────────────────────────

router.get('/integral-customers', wrap(async () => integralCustomerService.list()));
router.post('/integral-customers', wrap(async req => integralCustomerService.create(req.body || {})));
router.patch('/integral-customers/:id', wrap(async req => integralCustomerService.update(req.params.id, req.body || {})));
router.delete('/integral-customers/:id', wrap(async req => {
  await integralCustomerService.remove(req.params.id);
  return { deleted: true };
}));

module.exports = router;
