'use strict';
/**
 * Travel Rule / KYC 路由
 * 路由前缀：/api/tr（挂载于 index.js）
 *
 * 本文件只负责 HTTP 层（解析请求、组装响应），业务逻辑全部委托给 services/*。
 */
const express     = require('express');
const config       = require('../config');
const {
  sumsubGet, sumsubPost, sumsubDelete, sumsubPatch,
} = require('../services/sumsub-client');
const applicantService  = require('../services/applicant-service');
const trService          = require('../services/travel-rule-service');
const notify              = require('../services/notification-service');
const freezeCoordinator  = require('../services/freeze-coordinator-service');
const applicantPersist   = require('../services/applicant-persistence-service');
const trEventLog          = require('../services/tr-event-log');
const { verifySumsubSignature } = require('../webhooks/sumsub-signature');

const router = express.Router();

const { trLevelName, sdkTtlSecs, environments, defaultEnv, levelNames, kycLevelIndividual, kycLevelCompany } = config.sumsub;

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

// POST /api/tr/proxy — 通用 Sumsub API 代理，供 api-tester.html 调用
// body: { method, path, body, env }
// 后端负责签名，前端只传业务参数
router.post('/proxy', async (req, res) => {
  const { method = 'GET', path: apiPath, body: apiBody, env } = req.body;
  if (!apiPath) return res.status(400).json({ success: false, error: 'path is required' });

  try {
    const m = method.toUpperCase();
    let data;
    if      (m === 'GET')    data = await sumsubGet(apiPath, env);
    else if (m === 'POST')   data = await sumsubPost(apiPath, apiBody || {}, env);
    else if (m === 'DELETE') data = await sumsubDelete(apiPath, env);
    else if (m === 'PATCH')  data = await sumsubPatch(apiPath, apiBody || {}, env);
    else return res.status(400).json({ success: false, error: `Unsupported method: ${method}` });

    res.json({ success: true, data });
  } catch (e) {
    const errData = e?.response?.data || e.message;
    const status  = e?.response?.status || 500;
    console.error(`[Proxy] ${method} ${apiPath}`, errData);
    res.status(status).json({ success: false, error: errData, status });
  }
});

// GET /api/tr/meta — 前端读取可用环境（sandbox/production）与 level 列表
router.get('/meta', (req, res) => {
  res.json({
    success: true,
    data: {
      environments: Object.entries(environments).map(([key, e]) => ({
        key,
        label     : e.label || key,
        configured: !!(e.appToken && e.secretKey),
      })),
      defaultEnv,
      levelNames,
    },
  });
});

// POST /api/tr/init/out — 出金 SDK Token（手动测试用）
router.post('/init/out', wrap(async req => {
  const {
    userId, levelName, ttlInSecs,
    txnId, applicantWalletAddress, counterpartyWalletAddress,
    amount, currencyCode, cryptoChain,
    email, name,
    // applicant 类型与信息
    applicantType, applicantInfo,
    // 若前端已在 Step 0 完成 Applicant 检查/创建，传入其 id，强制复用同一条记录，
    // 不再按 userId 重新查找/创建，避免与 Step 0 使用的 applicant 产生分叉
    applicantId,
    // VASP 信息（机构间传输）: { originatorVasp: {...}, beneficiaryVasp: {...} }
    vasp,
    // 运行环境：'sandbox' | 'production'
    env,
  } = req.body;

  if (!userId)                    throw new Error('userId is required');
  if (!applicantWalletAddress)    throw new Error('applicantWalletAddress is required');
  if (!counterpartyWalletAddress) throw new Error('counterpartyWalletAddress is required');
  if (!amount)                    throw new Error('amount is required');
  if (!currencyCode)              throw new Error('currencyCode is required');

  // 步骤1+2：检查/创建 applicant（KYC/KYB level 按客户类型自动选择，与下方 TR SDK level 无关）
  // 若显式传入 applicantId（Step 0 已确认），直接复用该记录，不再重新查找/创建
  let applicantCreated, applicant;
  if (applicantId) {
    applicant        = await applicantService.getApplicant(applicantId, env);
    applicantCreated = false;
    console.log(`[TR] 出金：复用 Step 0 确认的 Applicant (id=${applicantId})`);
  } else {
    ({ created: applicantCreated, applicant } = await applicantService.getOrCreateApplicant(userId, {
      type: applicantType || 'individual',
      info: applicantInfo || {},
      env,
    }));
  }

  const txnInfo = {
    applicantWalletAddress,
    counterpartyWalletAddress,
    amount: parseFloat(amount),
    currencyCode,
    direction: 'out',
    ...(txnId       ? { txnId }       : {}),
    ...(cryptoChain ? { cryptoChain } : {}),
    ...(vasp        ? vasp            : {}),
  };
  const body = {
    userId,
    ttlInSecs : ttlInSecs || sdkTtlSecs,
    levelName : levelName || trLevelName,
    txnInfo,
  };
  const result = await sumsubPost('/resources/tr/sdk/init', body, env);
  result._applicant = { id: applicant.id, created: applicantCreated, type: applicantType || 'individual' };

  // 目标3：成功获取 token 后自动发邮件
  if (result.token && email) {
    const sent = await notify.sendOutboundManualEmail({
      toEmail     : email,
      toName      : name || '',
      sdkToken    : result.token,
      amount      : parseFloat(amount),
      currencyCode,
      direction   : 'out',
      fromWallet  : applicantWalletAddress,
      toWallet    : counterpartyWalletAddress,
      txnId,
    });
    result._emailSent = !!sent;
    if (sent) result._sdkUrl = sent.sdkUrl;
  }

  return result;
}));

// POST /api/tr/kyc/access-token — 检查/创建 applicant，并获取 KYC/KYB WebSDK AccessToken
// 用于在前端页面完成身份验证（个人）/尽职调查（企业）的独立 SDK 流程，
// 与上方 travel-rule SDK（/init/out、/init/in）是两个不同的 level/流程。
router.post('/kyc/access-token', wrap(async req => {
  const { userId, applicantType, applicantInfo, ttlInSecs, env } = req.body;
  if (!userId) throw new Error('userId is required');

  const type = applicantType || 'individual';
  const { created, applicant } = await applicantService.getOrCreateApplicant(userId, {
    type,
    info: applicantInfo || {},
    env,
  });

  const levelName = type === 'company' ? kycLevelCompany : kycLevelIndividual;
  const tokenData = await sumsubPost('/resources/accessTokens/sdk', {
    userId,
    levelName,
    ttlInSecs: ttlInSecs || sdkTtlSecs,
  }, env);

  return { created, applicantId: applicant.id, levelName, ...tokenData };
}));

// POST /api/tr/init/in — 入金 SDK Token（手动测试用）
router.post('/init/in', wrap(async req => {
  const { userId, levelName, ttlInSecs, beneficiaryTxnId, env } = req.body;

  if (!userId)           throw new Error('userId is required');
  if (!beneficiaryTxnId) throw new Error('beneficiaryTxnId is required');

  const body = {
    userId,
    ttlInSecs : ttlInSecs || sdkTtlSecs,
    txnInfo   : { beneficiaryTxnId },
    levelName : levelName || trLevelName,
  };
  return sumsubPost('/resources/tr/sdk/init', body, env);
}));

// GET /api/tr/applicants — 查询已批准的 Applicant 列表（供前端下拉框选择发送方/受益人）
// 数据库未配置或查询失败时返回空数组，前端应据此回退为手动输入
router.get('/applicants', wrap(async req => {
  const { type, env } = req.query;
  const rows = await applicantPersist.listApprovedApplicants({ type, env });
  return { items: rows };
}));

// GET /api/tr/txns — 查询交易列表
router.get('/txns', wrap(async req => {
  const { limit = 10, offset = 0, direction, wallet, env } = req.query;
  let path = `/resources/kyt/txns/list?limit=${limit}&offset=${offset}`;
  if (direction) path += `&direction=${direction}`;
  if (wallet)    path += `&applicantWalletAddress=${encodeURIComponent(wallet)}`;
  return sumsubGet(path, env);
}));

// GET /api/tr/txns/:txnId — 查询单条交易
router.get('/txns/:txnId', wrap(async req =>
  sumsubGet(`/resources/kyt/txns/${encodeURIComponent(req.params.txnId)}`, req.query.env)
));

// GET /api/tr/txns/:txnId/status — 查询 TR 状态
router.get('/txns/:txnId/status', wrap(async req =>
  sumsubGet(`/resources/kyt/txns/${encodeURIComponent(req.params.txnId)}/status`, req.query.env)
));

// ── Sumsub Webhook 接收 ──────────────────────────────────
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body));

    const sig    = req.headers['x-payload-digest'];
    const secret = config.app.webhookSecret;

    if (secret && sig) {
      if (!verifySumsubSignature(rawBody, sig, secret)) {
        console.warn('[TR Webhook] 签名验证失败');
        return res.status(403).json({ error: 'Invalid signature' });
      }
      console.log('[TR Webhook] 签名验证通过 ✅');
    }

    const payload = JSON.parse(rawBody.toString());
    trEventLog.add({ ...payload, _receivedAt: new Date().toISOString() });

    console.log('[TR Webhook] 接收成功:', payload.type, payload.kytTxnId || '');
    res.json({ success: true });  // 立即响应，异步处理后续逻辑

    // TR 状态变更 → 驱动 Fireblocks 冻结/解冻
    const trType = payload.type || '';
    if (trType === 'applicantKytTxnApproved' || trType === 'applicantKytTxnRejected') {
      await freezeCoordinator.handleTrStatusChange(payload);
    } else if (trType === 'applicantKytTxnAwaitingUser') {
      console.log(`[TR Webhook] TR 等待对方 VASP 响应 (kytTxnId=${payload.kytTxnId})，交易保持冻结`);
    } else if (trType === 'applicantCreated') {
      // Applicant 创建确认 → 登记表 PostgreSQL 持久化流程的第一个条件（见 applicant-persistence-service.js）
      await applicantPersist.handleApplicantCreatedWebhook(payload);
    } else if (trType === 'applicantReviewed') {
      // Applicant 审核结果 → 登记表 PostgreSQL 持久化流程的第二个条件（仅 GREEN 才写入）
      await applicantPersist.handleApplicantReviewedWebhook(payload);
    }
  } catch (e) {
    console.error('[TR Webhook] 异常:', e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// GET /api/tr/webhook/recent — 前端轮询最新事件
router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: trEventLog.recent(20) });
});

module.exports = router;
