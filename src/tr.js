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

router.post('/webhook', express.raw({ type: '*/*' }), (req, res) => {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body));

    console.log('[TR Webhook] rawBody:', rawBody.toString());
    console.log('[TR Webhook] Expected:', crypto.createHmac('sha256', process.env.WEBHOOK_SECRET).update(rawBody).digest('hex'));
    console.log('[TR Webhook] Received:', req.headers['x-payload-digest']);

    // 使用 HMAC_SHA256_HEX 验证签名
    const sig    = req.headers['x-payload-digest'];
    const secret = process.env.WEBHOOK_SECRET;

    if (secret && sig) {
      const expected = crypto.createHmac('sha256', secret)
                             .update(rawBody)
                             .digest('hex');
      if (expected !== sig) {
        console.warn('[TR Webhook] 签名验证失败');
        console.warn('[TR Webhook] Expected:', expected);
        console.warn('[TR Webhook] Received:', sig);
        return res.status(403).json({ error: 'Invalid signature' });
      }
      console.log('[TR Webhook] 签名验证通过 ✅');
    }

    const payload = JSON.parse(rawBody.toString());
    webhookStore.unshift({ ...payload, _receivedAt: new Date().toISOString() });


    if (webhookStore.length > 50) webhookStore.pop();

    console.log('[TR Webhook] 接收成功:', payload.type, payload.kytTxnId || '');
    res.json({ success: true });
  } catch (e) {
    console.error('[TR Webhook] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ════════════════════════════════════════════════════════
// 6.1 以下部分是修复签名验证问题的代码
// ════════════════════════════════════════════════════════
// router.post('/webhook', (req, res) => {
//   try {
//     // 打印所有请求头
//     console.log('[TR Webhook] Headers:', JSON.stringify(req.headers, null, 2));
//     console.log('[TR Webhook] Body type:', typeof req.body);
//     console.log('[TR Webhook] Is Buffer:', Buffer.isBuffer(req.body));

//     let rawBody;
//     if (Buffer.isBuffer(req.body)) {
//       rawBody = req.body;
//     } else if (typeof req.body === 'string') {
//       rawBody = Buffer.from(req.body);
//     } else {
//       rawBody = Buffer.from(JSON.stringify(req.body));
//     }

//     // 打印收到的签名和计算出的签名
//     const sig = req.headers['x-payload-digest'];
//     const sig256 = req.headers['x-payload-digest-alg'];
//     const secret = process.env.WEBHOOK_SECRET;

//     console.log('[TR Webhook] x-payload-digest:', sig);
//     console.log('[TR Webhook] x-payload-digest-alg:', sig256);
//     console.log('[TR Webhook] All sig headers:', 
//       Object.keys(req.headers).filter(h => h.includes('digest') || h.includes('sig') || h.includes('sign'))
//     );

//     if (secret && sig) {
//       const expected1 = crypto.createHmac('sha1', secret).update(rawBody).digest('hex');
//       const expected256 = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
//       console.log('[TR Webhook] Expected SHA1:', expected1);
//       console.log('[TR Webhook] Expected SHA256:', expected256);
//       console.log('[TR Webhook] Received sig:', sig);
//       console.log('[TR Webhook] SHA1 match:', expected1 === sig);
//       console.log('[TR Webhook] SHA256 match:', expected256 === sig);
//     }

//     // 暂时跳过验证，先接收
//     const payload = typeof req.body === 'object'
//       ? req.body
//       : JSON.parse(rawBody.toString());

//     webhookStore.unshift({ ...payload, _receivedAt: new Date().toISOString() });
//     if (webhookStore.length > 50) webhookStore.pop();

//     console.log('[TR Webhook] Received:', payload.type);
//     res.json({ success: true });
//   } catch (e) {
//     console.error('[TR Webhook] Error:', e.message);
//     res.status(500).json({ error: e.message });
//   }
// });

router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: webhookStore.slice(0, 20) });
});

module.exports = router;
