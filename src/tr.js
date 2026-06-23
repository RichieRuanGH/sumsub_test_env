/**
 * Travel Rule 路由模块
 * 挂载到 src/index.js：
 *   const trRouter = require('./tr');
 *   app.use('/api/tr', trRouter);
 */
const express = require('express');
const crypto  = require('crypto');
const axios   = require('axios');
const router  = express.Router();

const API_URL    = process.env.SUMSUB_API_URL  || 'https://api.sumsub.com';
const APP_TOKEN  = process.env.SUMSUB_APP_TOKEN;
const SECRET_KEY = process.env.SUMSUB_SECRET_KEY;

// ── 签名工具 ──────────────────────────────────────────
function sign(method, path, bodyStr = '') {
  const ts   = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto.createHmac('sha256', SECRET_KEY);
  hmac.update(ts + method.toUpperCase() + path + bodyStr);
  return {
    'X-App-Token'      : APP_TOKEN,
    'X-App-Access-Ts'  : ts,
    'X-App-Access-Sig' : hmac.digest('hex'),
    'Accept'           : 'application/json',
    'Content-Type'     : 'application/json',
  };
}

async function sumsubPost(path, body = {}) {
  const bodyStr = JSON.stringify(body);
  const res = await axios.post(API_URL + path, bodyStr, { headers: sign('POST', path, bodyStr) });
  return res.data;
}

async function sumsubGet(path) {
  const res = await axios.get(API_URL + path, { headers: sign('GET', path) });
  return res.data;
}

function wrap(fn) {
  return async (req, res) => {
    try {
      const data = await fn(req);
      res.json({ success: true, data });
    } catch (e) {
      const err = e?.response?.data || e.message;
      console.error('[TR]', err);
      res.status(500).json({ success: false, error: err });
    }
  };
}

// ════════════════════════════════════════════════════════
// 1. 初始化 TR SDK — 出金（direction: out）
//    POST /api/tr/init/out
// ════════════════════════════════════════════════════════
router.post('/init/out', wrap(async req => {
  const {
    userId,
    levelName,
    ttlInSecs = 3600,
    txnId,
    applicantWalletAddress,
    counterpartyWalletAddress,
    amount,
    currencyCode,
    cryptoChain,
  } = req.body;

  if (!userId)                   throw new Error('userId is required');
  if (!applicantWalletAddress)   throw new Error('applicantWalletAddress is required');
  if (!counterpartyWalletAddress)throw new Error('counterpartyWalletAddress is required');
  if (!amount)                   throw new Error('amount is required');
  if (!currencyCode)             throw new Error('currencyCode is required');

  const body = {
    userId,
    ttlInSecs,
    txnInfo: {
      applicantWalletAddress,
      counterpartyWalletAddress,
      amount: parseFloat(amount),
      currencyCode,
      direction: 'out',
    },
  };
  if (txnId)      body.txnInfo.txnId      = txnId;
  if (cryptoChain)body.txnInfo.cryptoChain = cryptoChain;
  if (levelName)  body.levelName           = levelName;

  return sumsubPost('/resources/tr/sdk/init', body);
}));

// ════════════════════════════════════════════════════════
// 2. 初始化 TR SDK — 入金（beneficiaryTxnId）
//    POST /api/tr/init/in
// ════════════════════════════════════════════════════════
router.post('/init/in', wrap(async req => {
  const { userId, levelName, ttlInSecs = 3600, beneficiaryTxnId } = req.body;

  if (!userId)           throw new Error('userId is required');
  if (!beneficiaryTxnId) throw new Error('beneficiaryTxnId is required');

  const body = {
    userId,
    ttlInSecs,
    txnInfo: { beneficiaryTxnId },
  };
  if (levelName) body.levelName = levelName;

  return sumsubPost('/resources/tr/sdk/init', body);
}));

// ════════════════════════════════════════════════════════
// 3. 查询 Travel Rule 交易列表
//    GET /api/tr/txns?limit=10&offset=0&direction=out
// ════════════════════════════════════════════════════════
router.get('/txns', wrap(async req => {
  const { limit = 10, offset = 0, direction, wallet } = req.query;
  let path = `/resources/kyt/txns?limit=${limit}&offset=${offset}`;
  if (direction) path += `&direction=${direction}`;
  if (wallet)    path += `&applicantWalletAddress=${encodeURIComponent(wallet)}`;
  return sumsubGet(path);
}));

// ════════════════════════════════════════════════════════
// 4. 查询单条交易详情
//    GET /api/tr/txns/:txnId
// ════════════════════════════════════════════════════════
router.get('/txns/:txnId', wrap(async req => {
  const { txnId } = req.params;
  return sumsubGet(`/resources/kyt/txns/${encodeURIComponent(txnId)}`);
}));

// ════════════════════════════════════════════════════════
// 5. 查询交易的 Travel Rule 状态
//    GET /api/tr/txns/:txnId/status
// ════════════════════════════════════════════════════════
router.get('/txns/:txnId/status', wrap(async req => {
  const { txnId } = req.params;
  return sumsubGet(`/resources/kyt/txns/${encodeURIComponent(txnId)}/status`);
}));

// ════════════════════════════════════════════════════════
// 6. 存储 webhook 事件（供前端轮询）
// ════════════════════════════════════════════════════════
const webhookStore = [];

router.post('/webhook', (req, res) => {
  try {
    let rawBody;

    // 兼容两种情况：Buffer 或已解析的 Object
    if (Buffer.isBuffer(req.body)) {
      rawBody = req.body;
    } else if (typeof req.body === 'string') {
      rawBody = Buffer.from(req.body);
    } else {
      rawBody = Buffer.from(JSON.stringify(req.body));
    }

    const sig    = req.headers['x-payload-digest'];
    const secret = process.env.WEBHOOK_SECRET;

    if (secret && sig) {
      const expected = crypto.createHmac('sha1', secret)
                             .update(rawBody)
                             .digest('hex');
      if (expected !== sig) {
        console.warn('[TR Webhook] 签名验证失败');
        return res.status(403).json({ error: 'Invalid signature' });
      }
    }

    const payload = typeof req.body === 'object'
      ? req.body
      : JSON.parse(rawBody.toString());

    webhookStore.unshift({ ...payload, _receivedAt: new Date().toISOString() });
    if (webhookStore.length > 50) webhookStore.pop();

    console.log('[TR Webhook]', payload.type, payload.kytTxnId || '');
    res.json({ success: true });
  } catch (e) {
    console.error('[TR Webhook] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: webhookStore.slice(0, 20) });
});

module.exports = router;
