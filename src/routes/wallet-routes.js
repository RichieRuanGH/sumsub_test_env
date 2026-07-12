'use strict';
/**
 * Wallet Address Book 路由
 * Wallet Address Book routes
 * 路由前缀：/api/wallet（挂载于 index.js）
 * Route prefix: /api/wallet (mounted in index.js)
 *
 * 独立模块：只依赖 services/wallet-address-service.js，
 * Standalone module: only depends on services/wallet-address-service.js,
 * 不改动、不依赖任何现有 /api/tr、/api/fireblocks 路由或业务逻辑。
 * does not modify or depend on any existing /api/tr, /api/fireblocks routes or business logic.
 */
const express      = require('express');
const walletService = require('../services/wallet-address-service');

const router = express.Router();

function wrap(fn) {
  return async (req, res) => {
    try {
      res.json({ success: true, data: await fn(req) });
    } catch (e) {
      const err = e?.response?.data || e.message;
      console.error('[Wallet Route]', err);
      res.status(500).json({ success: false, error: err });
    }
  };
}

// POST /api/wallet/import — 批量导入钱包地址到白名单地址簿
// POST /api/wallet/import — bulk import wallet addresses into the whitelisted address book
// body: { entries: [{ walletAddress?, walletAddressHash?, asset, chain }], env? }
router.post('/import', wrap(async req => {
  const { entries, env } = req.body;
  return walletService.importWalletAddresses(entries, env);
}));

// POST /api/wallet/hash — 按 Sumsub 规则生成钱包地址的 SHA-256 哈希（调试/校验用，不调用 Sumsub API）
// POST /api/wallet/hash — generate a SHA-256 hash of a wallet address per Sumsub rules (for debugging/validation, does not call the Sumsub API)
router.post('/hash', (req, res) => {
  const { walletAddress } = req.body;
  if (!walletAddress) return res.status(400).json({ success: false, error: 'walletAddress is required' });
  res.json({ success: true, data: { walletAddress, walletAddressHash: walletService.hashWalletAddress(walletAddress) } });
});

// POST /api/wallet/applicants/:applicantId/link — 关联钱包地址到指定 Applicant
// POST /api/wallet/applicants/:applicantId/link — link a wallet address to the specified Applicant
// body: { externalId, data: { cryptoChain, currencyCode, accountIdentifier?, accountIdentifierHash?, memo? }, institutionInfo?, env? }
router.post('/applicants/:applicantId/link', wrap(async req => {
  const { externalId, data, institutionInfo, env } = req.body;
  const paymentData = { externalId, data, ...(institutionInfo ? { institutionInfo } : {}) };
  return walletService.linkWalletToApplicant(req.params.applicantId, paymentData, env);
}));

module.exports = router;
