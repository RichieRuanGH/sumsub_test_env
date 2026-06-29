/**
 * Travel Rule 模块
 *
 * 导出两部分：
 *   module.exports.router，挂载到 /api/tr
 *   module.exports.service → 供 fireblocks.js 调用的业务函数集合
 */
const express    = require('express');
const crypto     = require('crypto');
const axios      = require('axios');
const nodemailer = require('nodemailer');
const config     = require('./config');

const router = express.Router();

const { apiUrl, appToken, secretKey, trLevelName, sdkTtlSecs } = config.sumsub;

// ════════════════════════════════════════════════════════
// Sumsub HTTP 客户端
// ════════════════════════════════════════════════════════
function sign(method, path, bodyStr = '') {
  const ts   = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto.createHmac('sha256', secretKey);
  hmac.update(ts + method.toUpperCase() + path + bodyStr);
  return {
    'X-App-Token'      : appToken,
    'X-App-Access-Ts'  : ts,
    'X-App-Access-Sig' : hmac.digest('hex'),
    'Accept'           : 'application/json',
    'Content-Type'     : 'application/json',
  };
}

async function sumsubGet(path) {
  const res = await axios.get(apiUrl + path, { headers: sign('GET', path) });
  return res.data;
}

async function sumsubPost(path, body = {}) {
  const bodyStr = JSON.stringify(body);
  const res = await axios.post(apiUrl + path, bodyStr, { headers: sign('POST', path, bodyStr) });
  return res.data;
}

// ════════════════════════════════════════════════════════
// 邮件发送（WebSDK 链接通知）
// ════════════════════════════════════════════════════════
let _mailer;
function getMailer() {
  if (!_mailer) {
    _mailer = nodemailer.createTransport({
      host: config.mail.host,
      port: config.mail.port,
      auth: { user: config.mail.user, pass: config.mail.pass },
    });
  }
  return _mailer;
}

async function sendSDKEmail({ toEmail, toName, sdkToken, amount, currencyCode }) {
  if (!config.mail.user || !config.mail.pass) {
    console.warn('[TR] 邮件未配置，跳过发送');
    return null;
  }
  const sdkUrl = `${config.app.baseUrl}/travel-rule.html`
               + `?token=${encodeURIComponent(sdkToken)}&direction=out`;
  const greeting = toName ? `您好，${toName}，` : '您好，';
  const info = await getMailer().sendMail({
    from   : `"${config.mail.fromName}" <${config.mail.fromAddress}>`,
    to     : toName ? `"${toName}" <${toEmail}>` : toEmail,
    subject: '【Travel Rule】请完成出金交易信息确认',
    text   : [
      greeting,
      '',
      '请点击以下链接完成 Travel Rule 出金信息确认：',
      sdkUrl,
      '',
      `金额：${amount} ${currencyCode}`,
      `链接将在 ${Math.round(config.sumsub.sdkTtlSecs / 3600)} 小时后过期。`,
    ].join('\n'),
  });
  console.log(`[TR] 邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
  return { messageId: info.messageId, sdkUrl };
}

// ════════════════════════════════════════════════════════
// 业务服务函数（导出供 fireblocks.js 使用）
// ════════════════════════════════════════════════════════

/**
 * 根据钱包地址查找已有 TR case。
 * 返回 { found: bool, txnId?, applicantId?, rawTxn? }
 */
async function findExistingCase(walletAddress) {
  try {
    const data = await sumsubGet(
      `/resources/kyt/txns?applicantWalletAddress=${encodeURIComponent(walletAddress)}&limit=5`
    );
    const txns = data?.list || data?.items || [];
    if (txns.length > 0) {
      const txn = txns[0];
      console.log(`[TR] 找到已有 case: txnId=${txn.id}, applicantId=${txn.applicantId}`);
      return { found: true, txnId: txn.id, applicantId: txn.applicantId, rawTxn: txn };
    }
    return { found: false };
  } catch (e) {
    console.warn('[TR] findExistingCase 查询失败:', e.message);
    return { found: false };
  }
}

/**
 * 通过 applicantId 获取 applicant 详情。
 */
async function getApplicant(applicantId) {
  return sumsubGet(`/resources/applicants/${applicantId}/one`);
}

/**
 * 通过 externalUserId 查找 applicant，不存在返回 null。
 */
async function findApplicant(externalUserId) {
  try {
    return await sumsubGet(
      `/resources/applicants/-;externalUserId=${encodeURIComponent(externalUserId)}/one`
    );
  } catch (e) {
    if (e?.response?.status === 404) return null;
    throw e;
  }
}

/**
 * 查找或创建 applicant。
 * 返回 { created: bool, applicant }
 */
async function getOrCreateApplicant(externalUserId) {
  const existing = await findApplicant(externalUserId);
  if (existing) {
    console.log(`[TR] Applicant 已存在: ${existing.id}`);
    return { created: false, applicant: existing };
  }
  const created = await sumsubPost(
    `/resources/applicants?levelName=${encodeURIComponent(trLevelName)}`,
    { externalUserId }
  );
  console.log(`[TR] Applicant 创建成功: ${created.id}`);
  return { created: true, applicant: created };
}

/**
 * 分支1：直接通过 API 提交 Travel Rule（applicant 已有验证数据）。
 * 调用 POST /resources/kyt/txns 以 applicantId + 交易信息直接创建 KYT/TR 记录。
 *
 * txnInfo 字段：fromWallet, toWallet, amount, currencyCode, cryptoChain, direction, txnId
 */
async function submitTravelRuleDirect(applicantId, txnInfo) {
  const body = {
    applicantId,
    info: {
      applicantWalletAddress    : txnInfo.fromWallet,
      counterpartyWalletAddress : txnInfo.toWallet,
      amount                    : txnInfo.amount,
      currencyCode              : txnInfo.currencyCode,
      direction                 : txnInfo.direction,
      txnId                     : txnInfo.txnId,
      ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
    },
  };
  return sumsubPost('/resources/kyt/txns', body);
}

/**
 * 分支2：生成 TR WebSDK Token，用于用户在前端页面完成 Travel Rule 确认。
 *
 * txnInfo 字段：fromWallet, toWallet, amount, currencyCode, cryptoChain, direction, txnId
 */
async function initWebSDKToken(externalUserId, txnInfo) {
  const body = {
    userId    : externalUserId,
    ttlInSecs : sdkTtlSecs,
    levelName : trLevelName,
    txnInfo   : {
      applicantWalletAddress    : txnInfo.fromWallet,
      counterpartyWalletAddress : txnInfo.toWallet,
      amount                    : txnInfo.amount,
      currencyCode              : txnInfo.currencyCode,
      direction                 : txnInfo.direction,
      txnId                     : txnInfo.txnId,
      ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
    },
  };
  return sumsubPost('/resources/tr/sdk/init', body);
}

// ════════════════════════════════════════════════════════
// Express 路由（测试 / 调试用）
// ════════════════════════════════════════════════════════

function wrap(fn) {
  return async (req, res) => {
    try {
      res.json({ success: true, data: await fn(req) });
    } catch (e) {
      const err = e?.response?.data || e.message;
      console.error('[TR Route]', err);
      res.status(500).json({ success: false, error: err });
    }
  };
}

// POST /api/tr/init/out — 出金 SDK Token（手动测试用）
router.post('/init/out', wrap(async req => {
  const {
    userId, levelName, ttlInSecs,
    txnId, applicantWalletAddress, counterpartyWalletAddress,
    amount, currencyCode, cryptoChain,
    email, name,
  } = req.body;

  if (!userId)                    throw new Error('userId is required');
  if (!applicantWalletAddress)    throw new Error('applicantWalletAddress is required');
  if (!counterpartyWalletAddress) throw new Error('counterpartyWalletAddress is required');
  if (!amount)                    throw new Error('amount is required');
  if (!currencyCode)              throw new Error('currencyCode is required');

  // 目标2：确保 applicant 存在，不存在则自动创建
  await getOrCreateApplicant(userId);

  const txnInfo = {
    applicantWalletAddress,
    counterpartyWalletAddress,
    amount: parseFloat(amount),
    currencyCode,
    direction: 'out',
    ...(txnId       ? { txnId }       : {}),
    ...(cryptoChain ? { cryptoChain } : {}),
  };
  const body = {
    userId,
    ttlInSecs : ttlInSecs || sdkTtlSecs,
    levelName : levelName || trLevelName,
    txnInfo,
  };
  const result = await sumsubPost('/resources/tr/sdk/init', body);

  // 目标3：成功获取 token 后自动发邮件
  if (result.token && email) {
    const sent = await sendSDKEmail({
      toEmail     : email,
      toName      : name || '',
      sdkToken    : result.token,
      amount      : parseFloat(amount),
      currencyCode,
    });
    result._emailSent = !!sent;
    if (sent) result._sdkUrl = sent.sdkUrl;
  }

  return result;
}));

// POST /api/tr/init/in — 入金 SDK Token（手动测试用）
router.post('/init/in', wrap(async req => {
  const { userId, levelName, ttlInSecs, beneficiaryTxnId } = req.body;

  if (!userId)           throw new Error('userId is required');
  if (!beneficiaryTxnId) throw new Error('beneficiaryTxnId is required');

  const body = {
    userId,
    ttlInSecs : ttlInSecs || sdkTtlSecs,
    txnInfo   : { beneficiaryTxnId },
    ...(levelName ? { levelName } : {}),
  };
  return sumsubPost('/resources/tr/sdk/init', body);
}));

// GET /api/tr/txns — 查询交易列表
router.get('/txns', wrap(async req => {
  const { limit = 10, offset = 0, direction, wallet } = req.query;
  let path = `/resources/kyt/txns?limit=${limit}&offset=${offset}`;
  if (direction) path += `&direction=${direction}`;
  if (wallet)    path += `&applicantWalletAddress=${encodeURIComponent(wallet)}`;
  return sumsubGet(path);
}));

// GET /api/tr/txns/:txnId — 查询单条交易
router.get('/txns/:txnId', wrap(async req =>
  sumsubGet(`/resources/kyt/txns/${encodeURIComponent(req.params.txnId)}`)
));

// GET /api/tr/txns/:txnId/status — 查询 TR 状态
router.get('/txns/:txnId/status', wrap(async req =>
  sumsubGet(`/resources/kyt/txns/${encodeURIComponent(req.params.txnId)}/status`)
));

// ── Sumsub Webhook 接收 ──────────────────────────────────
const webhookStore = [];

router.post('/webhook', express.raw({ type: '*/*' }), (req, res) => {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body));

    const sig    = req.headers['x-payload-digest'];
    const secret = config.app.webhookSecret;

    if (secret && sig) {
      const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
      if (expected !== sig) {
        console.warn('[TR Webhook] 签名验证失败');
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
    console.error('[TR Webhook] 异常:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/tr/webhook/recent — 前端轮询最新事件
router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: webhookStore.slice(0, 20) });
});

// ════════════════════════════════════════════════════════
// 导出
// ════════════════════════════════════════════════════════
module.exports = router;
module.exports.service = {
  findExistingCase,
  getApplicant,
  getOrCreateApplicant,
  submitTravelRuleDirect,
  initWebSDKToken,
};
