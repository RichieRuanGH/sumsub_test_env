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
const directSubmission    = require('../services/direct-submission-service');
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
    // 若调用方已通过独立的 Applicant 创建功能（POST /api/tr/kyc/access-token，前端 Step 0）
    // 确认过 Applicant，可传入其 id，仅用于在响应中只读回显该 Applicant 信息；
    // 本接口自身不做任何 Applicant 查找/创建，两者完全独立
    // If the caller already confirmed an Applicant via the standalone Applicant-creation feature
    // (POST /api/tr/kyc/access-token, frontend Step 0), its id may be passed here purely to echo
    // that Applicant's info back in the response (read-only); this endpoint itself performs no
    // Applicant lookup/creation of its own — the two are fully independent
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

  // 本接口不包含任何 Applicant 创建或检查逻辑（该逻辑独立存在于 applicantService.getOrCreateApplicant，
  // 由 POST /api/tr/kyc/access-token 单独暴露）。仅当调用方显式传入 applicantId 时才做只读查询，
  // 用于在响应中回显该 Applicant 信息；未传入则完全跳过，直接使用填写的 userId 调用 Sumsub SDK Init——
  // 该 userId 对应的 Applicant 是否存在、是否需要创建，完全交由 Sumsub 自行处理，不在本项目中进行干预
  // This endpoint contains no Applicant-creation or lookup logic of its own (that logic lives
  // independently in applicantService.getOrCreateApplicant, exposed separately via POST
  // /api/tr/kyc/access-token). A read-only lookup only happens when the caller explicitly passes
  // applicantId, purely to echo that Applicant's info back in the response; if omitted, this step is
  // skipped entirely and the SDK Init call proceeds directly with the userId as supplied. Whether an
  // Applicant exists for that userId, and whether one needs to be created, is left entirely to Sumsub
  // to handle — this project does not intervene
  const applicant = applicantId ? await applicantService.getApplicant(applicantId, env) : null;

  const txnInfo = {
    applicantWalletAddress,
    counterpartyWalletAddress,
    amount: parseFloat(amount),
    currencyCode,
    direction: 'out',
    // cryptoChain 对该 Sumsub 沙盒账号是必填项（即便是原生代币），留空/省略会返回 400 "must not be null"，
    // 因此原生代币回退为 currencyCode 本身（与 submitTravelRuleAutomated 的既有约定一致）
    // cryptoChain is required by this Sumsub sandbox account (even for native tokens); leaving it empty/omitted
    // returns a 400 "must not be null", so it falls back to currencyCode itself for native tokens
    // (consistent with the existing convention in submitTravelRuleAutomated)
    cryptoChain: cryptoChain || currencyCode,
    ...(txnId       ? { txnId }       : {}),
    ...(vasp        ? vasp            : {}),
  };
  const body = {
    userId,
    ttlInSecs : ttlInSecs || sdkTtlSecs,
    levelName : levelName || trLevelName,
    txnInfo,
  };
  const result = await sumsubPost('/resources/tr/sdk/init', body, env);
  if (applicant) result._applicant = { id: applicant.id, type: applicant.type };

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

// POST /api/tr/direct-submit — 出金直接提交完整 Travel Rule 记录（跳过 SDK，手动测试面板）
// POST /api/tr/direct-submit — outbound: directly submit a complete Travel Rule record (skips the SDK, manual test panel)
// 对应 Sumsub POST /resources/applicants/-/kyt/txns/-/data?levelName=...（"-" 通配符代替真实 applicantId，
// 因无预先存在的 Sumsub Applicant，见 direct-submission-service.js）；支持个人/公司四种发送方-受益人组合场景，
// Maps to Sumsub POST /resources/applicants/-/kyt/txns/-/data?levelName=... (the "-" wildcard stands in for a
// real applicantId, since there is no pre-existing Sumsub Applicant — see direct-submission-service.js);
// supports the four individual/company sender-beneficiary combination scenarios,
// 与 Step 0 / Step 1（SDK 流程）完全独立，不依赖预先创建的 Sumsub Applicant
// fully independent from Step 0 / Step 1 (the SDK flow) — does not depend on a pre-created Sumsub Applicant
router.post('/direct-submit', wrap(async req => {
  const {
    scenario, txnId, direction, env, levelName,
    applicantExternalUserId, applicantType,
    applicantFirstName, applicantLastName, applicantFirstNameEn, applicantLastNameEn,
    applicantFullName, applicantFullNameEn, applicantWallet,
    counterpartyType,
    counterpartyFirstName, counterpartyLastName, counterpartyFirstNameEn, counterpartyLastNameEn,
    counterpartyFullName, counterpartyFullNameEn, counterpartyWallet, counterpartyMemo,
    counterpartyVaspInternalId, counterpartyPaymentMethodType,
    amount, currencyCode, cryptoChain, contractAddress,
  } = req.body;

  const applicant = {
    type: applicantType || 'individual',
    externalUserId: applicantExternalUserId,
    firstName: applicantFirstName, lastName: applicantLastName,
    firstNameEn: applicantFirstNameEn, lastNameEn: applicantLastNameEn,
    fullName: applicantFullName, fullNameEn: applicantFullNameEn,
    accountId: applicantWallet,
  };
  const counterparty = {
    type: counterpartyType || 'individual',
    firstName: counterpartyFirstName, lastName: counterpartyLastName,
    firstNameEn: counterpartyFirstNameEn, lastNameEn: counterpartyLastNameEn,
    fullName: counterpartyFullName, fullNameEn: counterpartyFullNameEn,
    accountId: counterpartyWallet, memo: counterpartyMemo,
    vaspInternalId: counterpartyVaspInternalId, paymentMethodType: counterpartyPaymentMethodType,
  };

  if (!applicant.externalUserId) throw new Error('applicantExternalUserId is required');
  if (!applicant.accountId)      throw new Error('applicantWallet is required');
  if (!counterparty.accountId)   throw new Error('counterpartyWallet is required');
  if (!amount)                   throw new Error('amount is required');
  if (!currencyCode)             throw new Error('currencyCode is required');
  if (applicant.type === 'company' && !applicant.fullName) throw new Error('applicantFullName is required for company type');
  if (applicant.type === 'individual' && (!applicant.firstName || !applicant.lastName)) throw new Error('applicantFirstName/applicantLastName is required for individual type');
  if (counterparty.type === 'company' && !counterparty.fullName) throw new Error('counterpartyFullName is required for company type');
  if (counterparty.type === 'individual' && (!counterparty.firstName || !counterparty.lastName)) throw new Error('counterpartyFirstName/counterpartyLastName is required for individual type');

  return directSubmission.submitDirect({
    scenario, txnId, direction: direction || 'out', env, levelName,
    applicant, counterparty,
    amount: parseFloat(amount), currencyCode, cryptoChain, contractAddress,
  });
}));

// GET /api/tr/direct-submit/history — 查询直接提交历史记录，供前端"历史记录"下拉框回填表单
// GET /api/tr/direct-submit/history — query direct-submission history, for the frontend "history" dropdown to auto-fill the form
router.get('/direct-submit/history', wrap(async req => {
  const { scenario, env, limit } = req.query;
  const items = await directSubmission.listSubmissions({ scenario, env, limit: limit ? parseInt(limit) : 50 });
  return { items };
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

// {txnId} 既可以是 Sumsub 自己的内部交易 ID（kytTxnId，如 6a5c01b43a09e3fe4c151a08），
// 也可以是提交交易时使用的外部 txnId（如 direct_1784414643678，即交易记录 data.txnId 字段的值）——
// 后者需要先解析成 kytTxnId 再查询 Sumsub，因为 Sumsub 的查询接口只认自己签发的 ID，
// GET /resources/kyt/txns/query/-;data.txnId=... 会明确拒绝按 data.txnId 过滤
// （"not allowed in query criteria"）。解析分两步：
//   1. 先查本地 travel_rule_direct_submissions 表（本面板直接提交的交易，创建时已记下 kytTxnId，免一次网络请求）
//   2. 本地没有命中时（数据库未配置，或交易是通过 WebSDK/其他渠道创建、不在本地表里），
//      改用 Sumsub 官方支持的按外部字段反查单条记录的写法：GET /resources/kyt/txns/-;data.txnId={txnId}/one
// 两步都查不到就把原始输入原样传给 Sumsub，让它自己的错误照常返回
//
// {txnId} may be either Sumsub's own internal transaction id (kytTxnId, e.g. 6a5c01b43a09e3fe4c151a08)
// or the external txnId used when submitting a transaction (e.g. direct_1784414643678, the value of the
// transaction record's data.txnId field) — the latter must be resolved to a kytTxnId before querying
// Sumsub, since Sumsub's query endpoints only accept the id they themselves issued:
// GET /resources/kyt/txns/query/-;data.txnId=... explicitly rejects filtering by data.txnId
// ("not allowed in query criteria"). Resolution happens in two steps:
//   1. Check the local travel_rule_direct_submissions table first (transactions submitted directly from
//      this panel already have their kytTxnId recorded at creation time, so this avoids a network call)
//   2. If there's no local match (DB not configured, or the transaction was created via WebSDK/another
//      channel and never landed in the local table), fall back to Sumsub's own supported single-record
//      lookup-by-external-field syntax: GET /resources/kyt/txns/-;data.txnId={txnId}/one
// If neither step finds anything, the original input is passed through unchanged so Sumsub's own error
// surfaces normally
async function resolveTxnId(txnId, env) {
  const local = await directSubmission.resolveKytTxnId(txnId, env);
  if (local) return local;

  try {
    const remote = await sumsubGet(`/resources/kyt/txns/-;data.txnId=${encodeURIComponent(txnId)}/one`, env);
    if (remote?.id) return remote.id;
  } catch (e) {
    if (e?.response?.status !== 404) {
      console.warn('[TR Route] 按 data.txnId 反查 kytTxnId 失败:', e?.response?.data || e.message);
    }
  }
  return txnId;
}

// GET /api/tr/txns/:txnId — 查询单条交易
// GET /api/tr/txns/:txnId — query a single transaction
router.get('/txns/:txnId', wrap(async req =>
  sumsubGet(`/resources/kyt/txns/${encodeURIComponent(await resolveTxnId(req.params.txnId, req.query.env))}`, req.query.env)
));

// GET /api/tr/txns/:txnId/status — 查询 TR 状态
// GET /api/tr/txns/:txnId/status — query TR status
// 注意：Sumsub 并不存在独立的 GET /resources/kyt/txns/{id}/status 端点（实测该路径返回纯文本
// "HTTP 404 Not Found"，区别于已存在但方法不对的路径会返回的 405——说明这条路径本身就不存在，
// 之前的实现假设了一个并不存在的端点）。TR 状态实际上就内嵌在交易详情里的 review.reviewStatus /
// review.reviewResult.reviewAnswer 字段中，因此这里改为查询交易详情后提取这几个字段。
// Note: Sumsub has no standalone GET /resources/kyt/txns/{id}/status endpoint (verified: this path
// returns a plain-text "HTTP 404 Not Found", unlike an existing-path-wrong-method case which returns
// 405 — meaning the path itself doesn't exist; the previous implementation assumed an endpoint that
// was never real). The TR status actually lives inside the transaction detail's review.reviewStatus /
// review.reviewResult.reviewAnswer fields, so this now fetches the detail and extracts those.
router.get('/txns/:txnId/status', wrap(async req => {
  const kytTxnId = await resolveTxnId(req.params.txnId, req.query.env);
  const detail = await sumsubGet(`/resources/kyt/txns/${encodeURIComponent(kytTxnId)}`, req.query.env);
  const txn = detail?.list?.items?.[0] || detail;
  if (!txn?.id) throw new Error('Transaction not found');
  return {
    id: txn.id,
    reviewStatus: txn.review?.reviewStatus ?? null,
    reviewAnswer: txn.review?.reviewResult?.reviewAnswer ?? null,
    score: txn.score ?? null,
    txnInactive: txn.txnInactive ?? null,
  };
}));

// POST /api/tr/txns/:txnId/cancel — 手动取消 Travel Rule 交易
// POST /api/tr/txns/:txnId/cancel — manually cancel a Travel Rule transaction
// 参考 Sumsub 官方文档 Cancel Travel Rule Transaction:https://docs.sumsub.com/reference/cancel-travel-rule-transaction
// Reference: Sumsub's official Cancel Travel Rule Transaction docs
// 适用场景：TR 数据交换已完成(completed)但发送方决定不再广播链上转账，或链上交易尚未广播；
// Applicable when: the TR data exchange is completed but the sender decides not to broadcast on-chain, or the on-chain transaction hasn't been broadcast yet;
// 若交易已成功广播上链，应改用下方 hash 补全接口推进为 finished，而非取消
// if the transaction has already been successfully broadcast on-chain, use the hash-completion endpoint below to advance it to finished instead of cancelling
// {txnId} 为 Sumsub 系统的交易 ID（即 kytTxnId）
// {txnId} here is Sumsub's own transaction id (i.e. kytTxnId)
router.post('/txns/:txnId/cancel', wrap(async req => {
  const env = req.query.env || req.body?.env;
  return sumsubPost(`/resources/api/tr/${encodeURIComponent(await resolveTxnId(req.params.txnId, env))}/cancel`, {}, env);
}));

// PATCH /api/tr/txns/:txnId/hash — 手动补全区块链交易 Hash（paymentTxnId），使状态从 completed 变为 finished
// PATCH /api/tr/txns/:txnId/hash — manually supply the on-chain transaction hash (paymentTxnId) to advance status from completed to finished
// 参考 Sumsub 官方文档 Update Transaction with Blockchain TxID:https://docs.sumsub.com/reference/patch-transaction-with-chain-txid
// Reference: Sumsub's official Update Transaction with Blockchain TxID docs
// 注意：finished 状态为异步生效，不会在本次响应中立即体现
// Note: the finished status takes effect asynchronously and won't be reflected immediately in this response
router.patch('/txns/:txnId/hash', wrap(async req => {
  const { paymentTxnId, env } = req.body;
  if (!paymentTxnId) throw new Error('paymentTxnId is required');
  return sumsubPatch(`/resources/kyt/txns/${encodeURIComponent(await resolveTxnId(req.params.txnId, env))}/data/info`, { paymentTxnId }, env);
}));

// ── Sumsub Webhook 接收 ──────────────────────────────────
// Sumsub webhook receiver
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body));

    const sig = req.headers['x-payload-digest'];
    // sandbox/production 共用这一个接收地址，请求本身不带环境标识，两个 secret 都试一遍，
    // 命中任意一个就算验签通过（见 config.js 里 webhookSecretSandbox/webhookSecretProduction 的注释）
    // sandbox/production share this one receiving endpoint and the request carries no environment
    // marker, so both secrets are tried; a match against either one counts as a passing verification
    // (see the comment on webhookSecretSandbox/webhookSecretProduction in config.js)
    const candidateSecrets = [config.app.webhookSecretSandbox, config.app.webhookSecretProduction]
      .filter(Boolean);
    const uniqueSecrets = [...new Set(candidateSecrets)];

    if (uniqueSecrets.length && sig) {
      const verified = uniqueSecrets.some(secret => verifySumsubSignature(rawBody, sig, secret));
      if (!verified) {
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
