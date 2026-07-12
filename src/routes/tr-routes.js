'use strict';
/**
 * Travel Rule / KYC 路由
 * Travel Rule / KYC routes
 * 路由前缀：/api/tr（挂载于 index.js）
 * Route prefix: /api/tr (mounted in index.js)
 *
 * 本文件只负责 HTTP 层（解析请求、组装响应），业务逻辑全部委托给 services/*。
 * This file only handles the HTTP layer (parsing requests, assembling responses); all business logic is delegated to services/*.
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
const trHashSync          = require('../services/tr-hash-sync-service');
const counterpartyCapture = require('../services/counterparty-profile-capture-service');
const vaspDirectory       = require('../services/vasp-directory-service');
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
// POST /api/tr/proxy — generic Sumsub API proxy, called by api-tester.html
// body: { method, path, body, env }
// 后端负责签名，前端只传业务参数
// The backend handles signing; the frontend only passes business params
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
// GET /api/tr/meta — frontend reads the available environments (sandbox/production) and level list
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
// POST /api/tr/init/out — outbound SDK Token (for manual testing)
router.post('/init/out', wrap(async req => {
  const {
    userId, levelName, ttlInSecs,
    txnId, applicantWalletAddress, counterpartyWalletAddress,
    amount, currencyCode, cryptoChain,
    email, name,
    // applicant 类型与信息
    // Applicant type and info
    applicantType, applicantInfo,
    // 若前端已在 Step 0 完成 Applicant 检查/创建，传入其 id，强制复用同一条记录，
    // If the frontend already completed the Applicant check/create in Step 0, pass its id to force reuse of that same record,
    // 不再按 userId 重新查找/创建，避免与 Step 0 使用的 applicant 产生分叉
    // instead of re-looking-up/creating by userId, to avoid diverging from the applicant used in Step 0
    applicantId,
    // VASP 信息（机构间传输）: { originatorVasp: {...}, beneficiaryVasp: {...} }
    // VASP info (inter-institution transfer): { originatorVasp: {...}, beneficiaryVasp: {...} }
    vasp,
    // 运行环境：'sandbox' | 'production'
    // Runtime environment: 'sandbox' | 'production'
    env,
  } = req.body;

  if (!userId)                    throw new Error('userId is required');
  if (!applicantWalletAddress)    throw new Error('applicantWalletAddress is required');
  if (!counterpartyWalletAddress) throw new Error('counterpartyWalletAddress is required');
  if (!amount)                    throw new Error('amount is required');
  if (!currencyCode)              throw new Error('currencyCode is required');

  // 步骤1+2：检查/创建 applicant（KYC/KYB level 按客户类型自动选择，与下方 TR SDK level 无关）
  // Steps 1+2: check/create applicant (KYC/KYB level auto-selected by customer type, unrelated to the TR SDK level below)
  // 若显式传入 applicantId（Step 0 已确认），直接复用该记录，不再重新查找/创建
  // If applicantId is explicitly passed (confirmed in Step 0), reuse that record directly instead of re-looking-up/creating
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
  // Goal 3: automatically send email after successfully obtaining the token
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
// POST /api/tr/kyc/access-token — check/create applicant, and obtain a KYC/KYB WebSDK AccessToken
// 用于在前端页面完成身份验证（个人）/尽职调查（企业）的独立 SDK 流程，
// Used for a standalone SDK flow on the frontend page that completes identity verification (individual)/due diligence (company),
// 与上方 travel-rule SDK（/init/out、/init/in）是两个不同的 level/流程。
// which is a different level/flow from the travel-rule SDK above (/init/out, /init/in).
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
// POST /api/tr/init/in — inbound SDK Token (for manual testing)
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
// GET /api/tr/applicants — query the list of approved Applicants (for the frontend dropdown to select sender/beneficiary)
// 数据库未配置或查询失败时返回空数组，前端应据此回退为手动输入
// Returns an empty array when the database is not configured or the query fails; the frontend should fall back to manual input
router.get('/applicants', wrap(async req => {
  const { type, env } = req.query;
  const rows = await applicantPersist.listApprovedApplicants({ type, env });
  return { items: rows };
}));

// POST /api/tr/vasps/refresh — 手动刷新本地 VASP 目录缓存（对应白名单方案第三步）
// POST /api/tr/vasps/refresh — manually refresh the local VASP directory cache (corresponds to step 3 of the whitelist scheme)
router.post('/vasps/refresh', wrap(async req => {
  return vaspDirectory.refreshVaspCache(req.body.env);
}));

// GET /api/tr/vasps — 按名称模糊查询本地缓存的 VASP 列表
// GET /api/tr/vasps — fuzzy-search the locally cached VASP list by name
router.get('/vasps', wrap(async req => {
  const rows = await vaspDirectory.listCachedVasps(req.query.q || '');
  return { items: rows };
}));

// GET /api/tr/txns — 查询交易列表
// GET /api/tr/txns — query the transaction list
router.get('/txns', wrap(async req => {
  const { limit = 10, offset = 0, direction, wallet, env } = req.query;
  let path = `/resources/kyt/txns/list?limit=${limit}&offset=${offset}`;
  if (direction) path += `&direction=${direction}`;
  if (wallet)    path += `&applicantWalletAddress=${encodeURIComponent(wallet)}`;
  return sumsubGet(path, env);
}));

// GET /api/tr/txns/:txnId — 查询单条交易
// GET /api/tr/txns/:txnId — query a single transaction
router.get('/txns/:txnId', wrap(async req =>
  sumsubGet(`/resources/kyt/txns/${encodeURIComponent(req.params.txnId)}`, req.query.env)
));

// GET /api/tr/txns/:txnId/status — 查询 TR 状态
// GET /api/tr/txns/:txnId/status — query TR status
router.get('/txns/:txnId/status', wrap(async req =>
  sumsubGet(`/resources/kyt/txns/${encodeURIComponent(req.params.txnId)}/status`, req.query.env)
));

// ── Sumsub Webhook 接收 ──────────────────────────────────
// Sumsub webhook receiver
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
    res.json({ success: true });  // 立即响应，异步处理后续逻辑 / respond immediately, process the rest of the logic asynchronously

    // TR 状态变更 → 驱动 Fireblocks 冻结/解冻
    // TR status change → drives Fireblocks freeze/unfreeze
    const trType = payload.type || '';
    if (trType === 'applicantKytTxnApproved' || trType === 'applicantKytTxnRejected') {
      await freezeCoordinator.handleTrStatusChange(payload);
      if (trType === 'applicantKytTxnApproved') {
        // 出金分支2（WebSDK）审核通过 → 拉取完整 KYT 记录，捕获受益人身份 + 对方 VASP，
        // Outbound Branch 2 (WebSDK) approved → fetch the full KYT record, capture the beneficiary identity + counterparty VASP,
        // 写入数据库供下次同一 (applicant, 对方钱包) 命中新分支1（全自动）
        // and write it to the database so the next transaction with the same (applicant, counterparty wallet) hits the new Branch 1 (fully automated)
        await counterpartyCapture.handleApplicantKytTxnApprovedWebhook(payload);
      }
    } else if (trType === 'applicantKytTxnAwaitingUser') {
      console.log(`[TR Webhook] TR 等待对方 VASP 响应 (kytTxnId=${payload.kytTxnId})，交易保持冻结`);
    } else if (trType === 'applicantCreated') {
      // Applicant 创建确认 → 登记表 PostgreSQL 持久化流程的第一个条件（见 applicant-persistence-service.js）
      // Applicant creation confirmed → the first condition of the registration-table PostgreSQL persistence flow (see applicant-persistence-service.js)
      await applicantPersist.handleApplicantCreatedWebhook(payload);
    } else if (trType === 'applicantReviewed') {
      // Applicant 审核结果 → 登记表 PostgreSQL 持久化流程的第二个条件（仅 GREEN 才写入）
      // Applicant review result → the second condition of the registration-table PostgreSQL persistence flow (only written when GREEN)
      await applicantPersist.handleApplicantReviewedWebhook(payload);
    } else if (trType === 'applicantKytTxnCreated') {
      // 出金分支2（WebSDK）场景下，Sumsub KYT 记录此时才真正生成 → 补全链上哈希回传所需的 kytTxnId，
      // In the outbound Branch 2 (WebSDK) scenario, the Sumsub KYT record is only actually generated at this point → fill in the kytTxnId needed for the on-chain hash callback,
      // 同时补全受益人档案捕获所需的 kytTxnId（两者并列执行，互不干扰）
      // and also fill in the kytTxnId needed for beneficiary profile capture (both run in parallel, independent of each other)
      await trHashSync.handleApplicantKytTxnCreatedWebhook(payload);
      await counterpartyCapture.handleApplicantKytTxnCreatedWebhook(payload);
    }
  } catch (e) {
    console.error('[TR Webhook] 异常:', e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// GET /api/tr/webhook/recent — 前端轮询最新事件
// GET /api/tr/webhook/recent — frontend polls for the latest events
router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: trEventLog.recent(20) });
});

module.exports = router;
