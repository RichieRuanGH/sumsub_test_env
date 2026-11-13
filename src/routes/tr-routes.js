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
const { SumsubAuthService } = require('../../modules');
const { resolveAsset } = require('../../modules/src/_shared/asset-resolver');
const applicantService  = require('../services/applicant-service');
const trService          = require('../services/travel-rule-service');
const notify              = require('../services/notification-service');
const freezeCoordinator  = require('../services/freeze-coordinator-service');
const applicantPersist   = require('../services/applicant-persistence-service');
const trHashSync          = require('../services/tr-hash-sync-service');
const counterpartyCapture = require('../services/counterparty-profile-capture-service');
const vaspDirectory       = require('../services/vasp-directory-service');
const directSubmission    = require('../services/direct-submission-service');
const inboundCheckSubmission = require('../services/inbound-check-submission-service');
const trEventLog          = require('../services/tr-event-log');
const trStatusEvents      = require('../services/tr-status-event-service');
const companyClientService = require('../services/company-client-service');
const companyClientPersist = require('../services/company-client-persistence-service');
const counterpartyDirectory = require('../services/counterparty-directory-service');
const companyOutboundService = require('../services/company-outbound-service');
const unhostedWalletService = require('../services/unhosted-wallet-service');
const fbTxnPersist        = require('../services/fb-transaction-persistence-service');
const { verifySumsubSignature } = require('../webhooks/sumsub-signature');
const sumsubCredentialService = require('../services/sumsub-credential-service');
const credentialResolver = require('../services/sumsub-credential-resolver');
const sumsubClient = require('../services/sumsub-client');
const requestContext = require('../services/sumsub-request-context');
const levelSettings = require('../services/level-settings-service');
const trCompletionNotify = require('../services/tr-completion-notify-service');
const trApplicationNotify = require('../services/tr-application-notify-service');

const router = express.Router();

// trLevelName/levelNames/kycLevelIndividual/kycLevelCompany 不再从 config.sumsub 静态读取——
// 已按用户要求改为运行时可配置（Travel Rule 页面「TR环境配置 → Level 配置」），下方每个用到的地方
// 改为调用 level-settings-service.js 动态解析，见该文件头部注释。
// trLevelName/levelNames/kycLevelIndividual/kycLevelCompany are no longer read statically from
// config.sumsub — per the user's request these are now runtime-configurable (Travel Rule page's
// "TR Environment Config -> Level Config"); every usage below now dynamically resolves via
// level-settings-service.js instead, see that file's header comment.
const { sdkTtlSecs, environments, defaultEnv } = config.sumsub;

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

// 手动/页面操作三个入口（direct-submit、init/out、init/in）共用的凭证解析封装：
// 解析出凭证则用其 env 覆盖请求里的 env，并在 requestContext 里绑定 clientId 后执行 fn(resolvedEnv)；
// 未命中（页面顶部未选凭证，且系统也没设默认凭证）则保持改造前行为，直接用 req.body.env 执行
// fn(originalEnv)。解析只看页面顶部选择 + 系统默认两档——不再支持表单内单独覆盖，见
// sumsub-credential-resolver.js 头部注释（2026-08-08 用户明确约定）。
//
// Shared wrapper for the three manual/page-operated entry points (direct-submit, init/out,
// init/in): when a credential resolves, its env overrides the request's env, and fn(resolvedEnv)
// runs with clientId bound in requestContext; when unmatched (no top-bar selection, and no system
// default either), behavior is unchanged from before this feature — fn(originalEnv) runs directly
// against req.body.env. Resolution only considers the top-bar selection + system default — no more
// per-form override, see the header comment on sumsub-credential-resolver.js (user-confirmed rule,
// 2026-08-08).
// topBarCredentialId 可能来自 POST 的 body，也可能来自 GET/查询串风格 POST 的 query
// （"2.5 合规处理"/"入金检查"/"交易查询"整簇路由里 GET 和不带 JSON body 的 POST 都靠 query
// 传参，与手动出入金三个入口的纯 body 传参风格不同，这里两处都读一次，互不冲突）。
// topBarCredentialId may come from a POST body, or from a GET/querystring-style POST's query
// (the entire "2.5 compliance handling"/"inbound check"/"transaction query" route cluster passes
// params via query for both GET and body-less POST, a different style from the pure-body manual
// outbound/inbound entry points — read from both here, they never collide).
async function withResolvedCredential(req, fallbackEnv, fn) {
  const topBarCredentialId = req.body?.topBarCredentialId || req.query?.topBarCredentialId;
  const cred = await credentialResolver.resolveOutboundCredential({ topBarCredentialId });
  if (!cred) {
    // 2026-08-20：未命中时不再退回 fn(fallbackEnv) 静默走静态 .env 凭证——那是多租户凭证体系
    // 上线前的开发期兜底，用户已确认正式环境应改为直接报错，引导操作者去登记凭证。
    // 2026-08-20: no longer falls through to fn(fallbackEnv) against the static .env credential —
    // that was dev-era scaffolding predating the multi-tenant credential system; the user confirmed
    // production should error here instead, directing operators to register a credential.
    throw new Error('未找到已注册的 Sumsub 凭证（页面顶部未选择凭证，且系统也未设置默认凭证），请先在"Sumsub 凭证管理"中登记');
  }

  await sumsubClient.ensureDynamicCredential(cred.clientId, cred.env);
  return requestContext.runWithClientId(cred.clientId, () => fn(cred.env));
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
    // 2026-08-20：接入 withResolvedCredential，不再直接用 req.body.env 裸调静态凭证——
    // api-tester.html 没有 topBarCredentialId 选择器，这里会退回系统默认 DB 凭证，没有配置
    // 默认凭证时会明确报错，而不是静默使用静态 .env 凭证。
    // 2026-08-20: routed through withResolvedCredential instead of calling straight into the
    // static-credential path with req.body.env — api-tester.html has no topBarCredentialId
    // selector, so this falls back to the system-default DB credential; when none is configured it
    // errors clearly instead of silently using the static .env credential.
    const data = await withResolvedCredential(req, env, async (resolvedEnv) => {
      if      (m === 'GET')    return sumsubGet(apiPath, resolvedEnv);
      else if (m === 'POST')   return sumsubPost(apiPath, apiBody || {}, resolvedEnv);
      else if (m === 'DELETE') return sumsubDelete(apiPath, resolvedEnv);
      else if (m === 'PATCH')  return sumsubPatch(apiPath, apiBody || {}, resolvedEnv);
      throw Object.assign(new Error(`Unsupported method: ${method}`), { httpStatus: 400 });
    });

    res.json({ success: true, data });
  } catch (e) {
    if (e.httpStatus) return res.status(e.httpStatus).json({ success: false, error: e.message });
    const errData = e?.response?.data || e.message;
    const status  = e?.response?.status || 500;
    console.error(`[Proxy] ${method} ${apiPath}`, errData);
    res.status(status).json({ success: false, error: errData, status });
  }
});

// GET /api/tr/meta — 前端读取可用环境（sandbox/production）与 level 列表
// GET /api/tr/meta — frontend reads the available environments (sandbox/production) and level list
router.get('/meta', async (req, res) => {
  const levelNames = await levelSettings.getTrLevelNames();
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

// ── Sumsub 多租户凭证管理（sumsub_credentials 表）──────────────────────────
// ── Sumsub multi-tenant credential management (sumsub_credentials table) ──
// 右上角"⚙️ 凭证设置"面板的数据源；appToken/secretKey 一律掩码返回，永不回显明文
// Data source for the top-right "⚙️ Credential Settings" panel; appToken/secretKey are always
// returned masked, plaintext is never echoed back

// GET /api/tr/credentials — 列出全部凭证（掩码），?activeOnly=1 只返回启用中的
// GET /api/tr/credentials — lists all credentials (masked); ?activeOnly=1 returns only active ones
router.get('/credentials', wrap(async req => {
  return sumsubCredentialService.list({ activeOnly: req.query.activeOnly === '1' });
}));

// POST /api/tr/credentials — 新增一条凭证
// POST /api/tr/credentials — creates a credential
// body: { clientId, env, label?, apiUrl?, appToken, secretKey, webhookSecret?, isDefault? }
router.post('/credentials', wrap(async req => {
  return sumsubCredentialService.create(req.body);
}));

// PATCH /api/tr/credentials/:id — 更新一条凭证；secretKey/webhookSecret 留空/不传代表不修改
// PATCH /api/tr/credentials/:id — updates a credential; omitted/empty secretKey/webhookSecret means "don't change"
router.patch('/credentials/:id', wrap(async req => {
  return sumsubCredentialService.update(req.params.id, req.body);
}));

// DELETE /api/tr/credentials/:id — 彻底删除一条凭证（硬删除；仍被 Fireblocks workspace 绑定时会报错）
// DELETE /api/tr/credentials/:id — hard-deletes a credential (errors if still bound to a Fireblocks workspace)
router.delete('/credentials/:id', wrap(async req => {
  return sumsubCredentialService.remove(req.params.id);
}));

// POST /api/tr/credentials/test-connectivity — 测试凭证设置表单里尚未保存的 appToken/secretKey
// 是否能通过 Sumsub 鉴权，供"新增凭证"表单的"测试连接"按钮使用。
// POST /api/tr/credentials/test-connectivity — tests whether the appToken/secretKey currently typed
// into the credential settings form (not yet saved) can authenticate against Sumsub, used by the
// "add credential" form's "test connectivity" button.
// body: { appToken, secretKey, apiUrl? }——直接用请求体里的值现造一个 SumsubAuthService 实例测试，
// 不经过 sumsubCredentialService/DB，因为这组凭证此刻可能还没保存
// body: { appToken, secretKey, apiUrl? } — builds a throwaway SumsubAuthService directly from the
// request body values for the test, bypassing sumsubCredentialService/the DB entirely, since this
// credential pair may not be saved yet
//
// GET /resources/applicants/-;externalUserId=.../one 是项目里已有的最便宜的只读探测端点（见
// src/index.js 的健康检查用法）；用一个几乎不可能真实存在的 externalUserId 探测，命中 404 代表
// 签名通过、只是查无此人（预期结果，视为连通成功），命中 401/403 代表凭证本身无效。
// GET /resources/applicants/-;externalUserId=.../one is already the cheapest read-only probe
// endpoint used elsewhere in this project (see src/index.js's health-check usage); probing with a
// near-impossible-to-collide externalUserId means a 404 means the signature passed and it simply
// found no such applicant (the expected outcome, treated as "connected"), while a 401/403 means the
// credential itself is invalid.
// 无论鉴权成功/失败都 200 + { success:true, data:{ ok, ... } }——这是一次测试的正常结果，不是服务端错误
// Always 200 + { success:true, data:{ ok, ... } } whether auth succeeds or fails — that's a normal
// test outcome, not a server error
router.post('/credentials/test-connectivity', async (req, res) => {
  try {
    const { appToken, secretKey, apiUrl } = req.body;
    if (!appToken || !secretKey) {
      return res.status(400).json({ success: false, error: 'appToken/secretKey is required' });
    }
    const svc = new SumsubAuthService({ appToken, secretKey, apiUrl: apiUrl || undefined });
    const probePath = `/resources/applicants/-;externalUserId=__connectivity_test_${Date.now()}__/one`;
    try {
      await svc.get(probePath);
      res.json({ success: true, data: { ok: true } });
    } catch (e) {
      const status = e?.response?.status;
      if (status === 404) { res.json({ success: true, data: { ok: true } }); return; }
      res.json({ success: true, data: { ok: false, status, error: e?.response?.data || e.message } });
    }
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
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
  return withResolvedCredential(req, env, async (resolvedEnv) => {
    const applicant = applicantId ? await applicantService.getApplicant(applicantId, resolvedEnv) : null;

    // 手动表单里的币种/链可能是 Fireblocks assetId（来自预填/地址簿），发给 Sumsub 前转成通用代码 + 链
    // The currency/chain on the manual form may be a Fireblocks assetId (from prefill/the directory); converted to the generic code + chain before going to Sumsub
    const asset = resolveAsset(currencyCode, cryptoChain);
    const txnInfo = {
      applicantWalletAddress,
      counterpartyWalletAddress,
      amount: parseFloat(amount),
      currencyCode: asset.currencyCode,
      direction: 'out',
      // cryptoChain 对该 Sumsub 沙盒账号是必填项（即便是原生代币），留空/省略会返回 400 "must not be null"，
      // 因此原生代币回退为 currencyCode 本身（与 submitTravelRuleAutomated 的既有约定一致）
      // cryptoChain is required by this Sumsub sandbox account (even for native tokens); leaving it empty/omitted
      // returns a 400 "must not be null", so it falls back to currencyCode itself for native tokens
      // (consistent with the existing convention in submitTravelRuleAutomated)
      cryptoChain: asset.cryptoChain || asset.currencyCode,
      ...(txnId       ? { txnId }       : {}),
      ...(vasp        ? vasp            : {}),
    };
    const body = {
      userId,
      ttlInSecs : ttlInSecs || sdkTtlSecs,
      levelName : levelName || await levelSettings.getTrLevelName(),
      txnInfo,
    };
    const result = await sumsubPost('/resources/tr/sdk/init', body, resolvedEnv);
    if (applicant) result._applicant = { id: applicant.id, type: applicant.type };

    // 目标3：成功获取 token 后自动发邮件
    // Goal 3: automatically send email after successfully obtaining the token
    if (result.token && email) {
      const sent = await notify.sendOutboundManualEmail({
        toEmail     : email,
        // 运营手动填写的姓名——尊重原样，不用登记的公司名覆盖（与自动化流程不同，这里是人工
        // 主动测试/操作，见 2026-08-07 与用户确认的决定）
        // Manually entered by staff — respected as-is, not overridden by any registered company
        // name (unlike the automated flows, this is a deliberate human-operated action; per the
        // 2026-08-07 decision confirmed with the user)
        toName      : name || '',
        sdkUrl      : trService.resolveSdkUrl(result, 'out'),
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
  });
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
  const levelName = await levelSettings.getKycLevelByType(type);
  const { created, applicant } = await applicantService.getOrCreateApplicant(userId, {
    type,
    info: applicantInfo || {},
    // 显式传 levelName，绕开 applicantService 内部构造时注入的静态 config.sumsub 默认值——
    // 新建 applicant 时统一用 Level 配置页当前生效的值
    // Explicitly pass levelName, bypassing the static config.sumsub default injected into
    // applicantService at construction time — a newly-created applicant always uses whatever the
    // Level Config page currently has in effect
    levelName,
    env,
  });

  const tokenData = await sumsubPost('/resources/accessTokens/sdk', {
    userId,
    levelName,
    ttlInSecs: ttlInSecs || sdkTtlSecs,
  }, env);

  return { created, applicantId: applicant.id, levelName, ...tokenData };
}));

// POST /api/tr/direct-submit — 手动出金：手动提交出金 Travel Rule 记录（跳过 SDK）
// POST /api/tr/direct-submit — manual outbound: manually submit an outbound Travel Rule record (skips the SDK)
// 对应 Sumsub POST /resources/applicants/-/kyt/txns/-/data?levelName=...（"-" 通配符代替真实 applicantId，
// 因无预先存在的 Sumsub Applicant，见 direct-submission-service.js）；支持个人/公司四种发送方-受益人组合场景，
// Maps to Sumsub POST /resources/applicants/-/kyt/txns/-/data?levelName=... (the "-" wildcard stands in for a
// real applicantId, since there is no pre-existing Sumsub Applicant — see direct-submission-service.js);
// supports the four individual/company sender-beneficiary combination scenarios,
// 发送方从"本公司客户"下拉框选择时，前端会带上该客户已有的 applicantId——此时改走 Sumsub 的姊妹端点
// （已存在 Applicant，见 direct-submission-service.js 的 submitDirect() 内部分支），无需 levelName
// When the sender is picked from the "our company clients" dropdown, the frontend forwards that
// client's existing applicantId — this switches to Sumsub's sibling endpoint (existing Applicant,
// see the branch inside direct-submission-service.js's submitDirect()), no levelName needed
// 与 Step 0 / Step 1（SDK 流程）完全独立，不依赖预先创建的 Sumsub Applicant
// fully independent from Step 0 / Step 1 (the SDK flow) — does not depend on a pre-created Sumsub Applicant
router.post('/direct-submit', wrap(async req => {
  const {
    scenario, txnId, direction, env, levelName, applicantId,
    applicantExternalUserId, applicantType,
    applicantFirstName, applicantLastName, applicantFirstNameEn, applicantLastNameEn,
    applicantFullName, applicantFullNameEn, applicantWallet,
    applicantRegistrationNumber, applicantAddressCountry,
    counterpartyType,
    counterpartyFirstName, counterpartyLastName, counterpartyFirstNameEn, counterpartyLastNameEn,
    counterpartyFullName, counterpartyFullNameEn, counterpartyWallet, counterpartyMemo,
    counterpartyVaspInternalId, counterpartyPaymentMethodType,
    counterpartyRegistrationNumber, counterpartyAddressCountry, counterpartyExternalUserId,
    amount, currencyCode, cryptoChain, contractAddress,
  } = req.body;

  const applicant = {
    type: applicantType || 'individual',
    externalUserId: applicantExternalUserId,
    firstName: applicantFirstName, lastName: applicantLastName,
    firstNameEn: applicantFirstNameEn, lastNameEn: applicantLastNameEn,
    fullName: applicantFullName, fullNameEn: applicantFullNameEn,
    accountId: applicantWallet,
    registrationNumber: applicantRegistrationNumber, addressCountry: applicantAddressCountry,
  };
  const counterparty = {
    type: counterpartyType || 'individual',
    firstName: counterpartyFirstName, lastName: counterpartyLastName,
    firstNameEn: counterpartyFirstNameEn, lastNameEn: counterpartyLastNameEn,
    fullName: counterpartyFullName, fullNameEn: counterpartyFullNameEn,
    accountId: counterpartyWallet, memo: counterpartyMemo,
    vaspInternalId: counterpartyVaspInternalId, paymentMethodType: counterpartyPaymentMethodType,
    registrationNumber: counterpartyRegistrationNumber, addressCountry: counterpartyAddressCountry,
    // 选填：对手方在我方系统内的用户标识 → Sumsub counterparty.externalUserId
    // Optional: the counterparty's user id in our system -> Sumsub counterparty.externalUserId
    externalUserId: counterpartyExternalUserId,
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

  return withResolvedCredential(req, env, (resolvedEnv) => directSubmission.submitDirect({
    scenario, txnId, direction: direction || 'out', env: resolvedEnv, levelName, applicantId,
    applicant, counterparty,
    amount: parseFloat(amount), currencyCode, cryptoChain, contractAddress,
  }));
}));

// GET /api/tr/direct-submit/history — 查询直接提交历史记录，供前端"历史记录"下拉框回填表单
// GET /api/tr/direct-submit/history — query direct-submission history, for the frontend "history" dropdown to auto-fill the form
router.get('/direct-submit/history', wrap(async req => {
  const { scenario, env, direction, applicantExternalUserId, success, limit, offset } = req.query;
  const filter = { scenario, env, direction, applicantExternalUserId, success };
  const [items, total] = await Promise.all([
    directSubmission.listSubmissions({ ...filter, limit: limit ? parseInt(limit) : 50, offset }),
    directSubmission.countSubmissions(filter),
  ]);
  return { items, total };
}));

// POST /api/tr/init/in — 入金 SDK Token（手动测试用）
// POST /api/tr/init/in — inbound SDK Token (for manual testing)
router.post('/init/in', wrap(async req => {
  const { userId, levelName, ttlInSecs, beneficiaryTxnId, env } = req.body;

  if (!userId)           throw new Error('userId is required');
  if (!beneficiaryTxnId) throw new Error('beneficiaryTxnId is required');

  return withResolvedCredential(req, env, async (resolvedEnv) => {
    const body = {
      userId,
      ttlInSecs : ttlInSecs || sdkTtlSecs,
      txnInfo   : { beneficiaryTxnId },
      levelName : levelName || await levelSettings.getTrLevelName(),
    };
    return sumsubPost('/resources/tr/sdk/init', body, resolvedEnv);
  });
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
  return withResolvedCredential(req, env, (resolvedEnv) => {
    let path = `/resources/kyt/txns/list?limit=${limit}&offset=${offset}`;
    if (direction) path += `&direction=${direction}`;
    if (wallet)    path += `&applicantWalletAddress=${encodeURIComponent(wallet)}`;
    return sumsubGet(path, resolvedEnv);
  });
}));

// GET /api/tr/txns/query-inbound — 灵活查询入金 Travel Rule 交易（供「入金检查」面板人工核对使用）
// GET /api/tr/txns/query-inbound — flexible inbound Travel Rule transaction lookup (used by the "inbound check" panel for manual review)
// 对应官方文档 Find specific TR transactions 的两步查询法：paymentTxnId 可用时单独判定，
// 否则按调用方实际提供的其余字段（钱包/币种/链/金额范围/日期范围）任意组合查询，未提供的字段直接省略，
// 不强制要求任何字段齐全——与 findInboundTxn（自动化查重，故意收紧要求）是两个不同用途的函数，见 travel-rule.service.js 注释
// Corresponds to the official Find specific TR transactions doc's two-step approach: paymentTxnId
// alone when available, otherwise any combination of whatever the caller actually supplies
// (wallets/currency/chain/amount range/date range) — unsupplied fields are simply omitted, no field
// is required. Distinct in purpose from findInboundTxn (automated dedup, deliberately strict), see
// the comment in travel-rule.service.js
// query: paymentTxnId? beneficiaryWallet? counterpartyWallet? currencyCode? cryptoChain? amountMin? amountMax? txnDateFrom? txnDateTo? limit? env?
router.get('/txns/query-inbound', wrap(async req => {
  const {
    paymentTxnId, beneficiaryWallet, counterpartyWallet,
    currencyCode, cryptoChain, amountMin, amountMax,
    txnDateFrom, txnDateTo, limit, env,
  } = req.query;
  return withResolvedCredential(req, env, async (resolvedEnv) => {
    const items = await trService.queryInboundTxns({
      paymentTxnId, beneficiaryWallet, counterpartyWallet, currencyCode, cryptoChain,
      amountMin: amountMin !== undefined ? parseFloat(amountMin) : undefined,
      amountMax: amountMax !== undefined ? parseFloat(amountMax) : undefined,
      txnDateFrom, txnDateTo, limit,
    }, resolvedEnv);
    return { items };
  });
}));

// POST /api/tr/txns/inbound — 手动创建入金 Travel Rule 交易（"After Deposit" 直接 API 方式，direction=in）
// POST /api/tr/txns/inbound — manually create an inbound Travel Rule transaction (the "After Deposit" direct API approach, direction=in)
// 供「入金检查」面板在 query-inbound 查无结果时使用：手动填双方交易信息后调用，
// 对应 trService.createInboundTravelRule()，POST /resources/applicants/{applicantId}/kyt/txns/-/data
// Used by the "inbound check" panel when query-inbound finds nothing: manually fill in both
// parties' transaction info and call this. Maps to trService.createInboundTravelRule(), POST /resources/applicants/{applicantId}/kyt/txns/-/data
//
// 2026-08-08 修复两处问题（详见 travel-rule.service.js 的 createInboundTravelRule() 头部注释）：
// 1. 此前 paymentTxnId（前端"链上交易哈希"字段）被错误地当成我方内部 txnId 使用，从未真正
//    塞进 info.paymentTxnId 提交给 Sumsub——现在正确映射到 txnInfo.txHash，内部 txnId 改为
//    单独生成；官方文档明确 paymentTxnId 是 After Deposit 场景的必填字段，此处一并改为必填校验。
// 2. 补上此前缺失的 applicant 解析步骤（createInboundTravelRule() 现在需要调用方传入已解析好的
//    applicant，而不是自己创建）。
// Fixed two issues, 2026-08-08 (see the header comment on createInboundTravelRule() in
// travel-rule.service.js for details):
// 1. paymentTxnId (the frontend's "on-chain tx hash" field) was previously mistakenly used as our
//    internal txnId, never actually making it into info.paymentTxnId sent to Sumsub — now correctly
//    mapped to txnInfo.txHash, with the internal txnId generated separately; the official docs state
//    paymentTxnId is required for the After Deposit scenario, now validated as required here too.
// 2. Added the previously-missing applicant resolution step (createInboundTravelRule() now expects
//    the caller to pass in an already-resolved applicant, rather than creating one itself).
// 2026-08-09 补上持久化：此前这个接口是纯 Sumsub API 透传，不管成功失败都不落任何库——
// "入金检查"面板手动创建的记录完全没有可查询/可监控的痕迹（与"直接提交"卡片——手动出金唯一
// 落库的入口——不对称）。现在改为不管成功失败都写一条到 travel_rule_inbound_check_submissions，
// 写法与 direct-submission-service.js 的 submitDirect() 完全一致：先声明请求体，try 成功路径记
// success:true，catch 失败路径记 success:false 但依然把原始异常继续往上抛，不改变这个接口本身
// 的返回值/异常行为。
// 2026-08-09: added persistence — this endpoint was previously a bare Sumsub API passthrough, with
// nothing persisted regardless of success or failure (asymmetric with the "direct submit" card, the
// only persisted entry point for manual outbound). Now a row is written to
// travel_rule_inbound_check_submissions either way, following the exact same approach as
// direct-submission-service.js's submitDirect(): build the request body up front, record
// success:true on the happy path, record success:false on failure but still rethrow the original
// exception unchanged — this endpoint's own return value/exception behavior is unaffected.
//
// 2026-08-12 新增：发送方钱包未登记在交易对手地址簿时，跳过直接 API、改走 WebSDK 兜底。
// 判定依据是服务端自己查 counterpartyDirectory.findEntryByWallet(fromWallet)（与自动化入金
// Step 0b 同一个查询），不看前端是否点过"从地址簿选择"——不管操作员是选的还是手动填的，
// 只要这个地址本来就在地址簿里就算"已知"。未登记时说明我们对这个发送方一无所知，直接提交给
// Sumsub 大概率只会换来一次 onHold（"Not enough counterparty data"，见此前对交易
// 615bf24a-7dc5-4fc9-a915-873950a8f6fe 的排查），再等 unhosted-wallet-service.js 的 onHold
// 补救逻辑事后生成链接——不如提前判断，直接跳过这趟"提交→onHold→事后补救"的往返，
// 立即调 trService.initInboundWebSDK()（与自动化入金分支2b、company-outbound-service.js 分支2
// 同一个函数）生成链接，发给受益方（我方登记客户）。paymentTxnId 按用户要求保持两条路径都必填，
// 不因为走 SDK 就放松。
// Added 2026-08-12: when the sender wallet isn't registered in the counterparty directory, skips
// the direct API and falls back to WebSDK instead. The determination is made server-side via
// counterpartyDirectory.findEntryByWallet(fromWallet) (the same lookup automated inbound's Step 0b
// uses) — not by whether the frontend's "select from directory" dropdown was used; whether the
// operator picked it or typed it manually, the address counts as "known" as long as it's on file.
// When unregistered, we know nothing about this sender, and submitting directly to Sumsub would
// most likely just come back onHold ("Not enough counterparty data" — see the earlier investigation
// of transaction 615bf24a-7dc5-4fc9-a915-873950a8f6fe), followed by unhosted-wallet-service.js's
// onHold remediation generating a link after the fact anyway — better to make that call upfront and
// skip the "submit -> onHold -> remediate later" round trip, calling
// trService.initInboundWebSDK() immediately instead (the same function automated inbound's Branch 2b
// and company-outbound-service.js's Branch 2 already use) to generate a link and send it to the
// beneficiary (our registered client). paymentTxnId stays required on both paths per the user's
// choice — not relaxed just because this path goes through SDK.
router.post('/txns/inbound', wrap(async req => {
  const { userId, userName, toWallet, fromWallet, amount, currencyCode, cryptoChain, paymentTxnId, env } = req.body;
  if (!userId)    throw new Error('userId (受益方 externalUserId) is required');
  if (!toWallet)  throw new Error('toWallet (我方/受益方钱包) is required');
  if (!fromWallet) throw new Error('fromWallet (发送方钱包) is required');
  if (!amount)     throw new Error('amount is required');
  if (!currencyCode) throw new Error('currencyCode is required');
  if (!paymentTxnId) throw new Error('paymentTxnId (链上交易哈希，After Deposit 场景 Sumsub 官方要求必填) is required');

  return withResolvedCredential(req, env, async (resolvedEnv) => {
    const txnId = `manual_in_${Date.now()}`;
    const txnInfo = {
      txnId, userId, userName, toWallet, fromWallet,
      amount: parseFloat(amount), currencyCode, cryptoChain,
      txHash: paymentTxnId,
    };
    const persistParams = {
      txnId, beneficiaryExternalUserId: userId, beneficiaryName: userName, toWallet, fromWallet,
      amount: parseFloat(amount), currencyCode, cryptoChain, paymentTxnId, env: resolvedEnv,
      requestBody: txnInfo,
    };

    let applicant;
    try {
      // 2026-08-12 用户明确要求：手动入金 Step B 解析/创建的 applicant 统一按 company 处理，
      // 不再依赖 individual 默认值。
      // 2026-08-12 per explicit user instruction: the applicant resolved/created here for manual
      // inbound Step B is now always company, no longer relying on the individual default.
      ({ applicant } = await applicantService.getOrCreateApplicant(userId, {
        type: 'company', levelName: await levelSettings.getKycLevelCompany(), env: resolvedEnv,
      }));
    } catch (e) {
      await inboundCheckSubmission.persistAttempt({ ...persistParams, responseBody: e?.response?.data || { message: e.message }, success: false });
      await trApplicationNotify.notifySubmissionFailed({
        scenario: 'manual_inbound', direction: 'in',
        applicantLabel: userName, applicantWallet: toWallet,
        counterpartyWallet: fromWallet,
        amount: parseFloat(amount), currencyCode, cryptoChain,
        errorMessage: JSON.stringify(e?.response?.data || e.message),
      });
      throw e;
    }

    // 发送方是否已在地址簿登记——命中则附上已知身份（让直接提交尽量完整，与自动化入金一致），
    // 未命中则整个跳过直接 API，走下面的 WebSDK 兜底分支
    // Whether the sender is already on file in the directory — a hit attaches its known identity
    // (making the direct submission as complete as possible, consistent with automated inbound);
    // a miss skips the direct API entirely and falls into the WebSDK fallback branch below
    let directoryEntry = null;
    try {
      directoryEntry = await counterpartyDirectory.findEntryByWallet(fromWallet, resolvedEnv, { currencyCode });
    } catch (e) {
      console.warn('[入金检查 Step B] 交易对手地址簿匹配失败，按未登记处理:', e.message);
    }

    if (!directoryEntry) {
      console.log(`[入金检查 Step B] 发送方钱包 ${fromWallet} 未登记在交易对手地址簿，跳过直接 API，改走 WebSDK 兜底`);
      let tokenData;
      try {
        tokenData = await trService.initInboundWebSDK({ ...txnInfo, levelName: await levelSettings.getTrLevelName() }, resolvedEnv);
      } catch (e) {
        await inboundCheckSubmission.persistAttempt({ ...persistParams, applicantId: applicant?.id, responseBody: e?.response?.data || { message: e.message }, success: false });
        await trApplicationNotify.notifySubmissionFailed({
          scenario: 'manual_inbound', direction: 'in',
          applicantLabel: userName, applicantWallet: toWallet,
          counterpartyWallet: fromWallet,
          amount: parseFloat(amount), currencyCode, cryptoChain,
          errorMessage: JSON.stringify(e?.response?.data || e.message),
        });
        throw e;
      }

      const sdkUrl = trService.resolveSdkUrl(tokenData, 'in');
      // 收件邮箱：Step B 表单没有单独的邮箱输入框，按 userId 反查已登记本公司客户的 notify_email/
      // company name——与自动化入金"命中已登记客户优先用其 notify_email"同一惯例；查不到时不发信，
      // 但链接仍会原样出现在响应里，供操作员自行复制发送。
      // Recipient email: Step B's form has no dedicated email input, so it's resolved by looking up
      // a registered company client's notify_email/company name via userId — the same convention
      // automated inbound uses ("prefer a matched registered client's notify_email"). When no match
      // is found, no email is sent, but the link still appears as-is in the response for the
      // operator to copy and send manually.
      const client = await companyClientPersist.findClientByExternalUserId(userId);
      const notifyEmail = client?.notify_email || null;
      const notifyName  = client?.company_info?.companyName || userName || null;
      let emailSent = false, emailError = null;
      if (sdkUrl && notifyEmail) {
        try {
          await notify.sendTransactionEmail({ toEmail: notifyEmail, toName: notifyName, sdkUrl, txnInfo: { ...txnInfo, direction: 'in' } });
          emailSent = true;
        } catch (e) {
          emailError = e?.response?.data || e.message;
          console.error('[入金检查 Step B] WebSDK 链接已生成但邮件发送失败，需人工核实/补发:', emailError);
        }
      } else if (sdkUrl) {
        console.warn(`[入金检查 Step B] userId=${userId} 未匹配到已登记本公司客户的通知邮箱，跳过发送（链接见响应体）`);
      }

      const result = { ...tokenData, _sdkUrl: sdkUrl, _emailSent: emailSent, _emailTo: notifyEmail, _emailError: emailError, _reason: 'sender_not_in_directory' };
      await inboundCheckSubmission.persistAttempt({ ...persistParams, applicantId: applicant?.id, responseBody: result, success: true });
      return result;
    }

    txnInfo.counterpartyDirectoryEntry = directoryEntry;
    try {
      const result = await trService.createInboundTravelRule(applicant, txnInfo, resolvedEnv);
      await inboundCheckSubmission.persistAttempt({ ...persistParams, applicantId: applicant?.id, responseBody: result, success: true });
      return result;
    } catch (e) {
      await inboundCheckSubmission.persistAttempt({ ...persistParams, applicantId: applicant?.id, responseBody: e?.response?.data || { message: e.message }, success: false });
      await trApplicationNotify.notifySubmissionFailed({
        scenario: 'manual_inbound', direction: 'in',
        applicantLabel: userName, applicantWallet: toWallet,
        counterpartyLabel: directoryEntry.label, counterpartyWallet: fromWallet,
        amount: parseFloat(amount), currencyCode, cryptoChain,
        errorMessage: JSON.stringify(e?.response?.data || e.message),
      });
      throw e;
    }
  });
}));

// GET /api/tr/txns/inbound/history — 查询手动入金检查（After Deposit Step B）历史提交记录，
// 供「TR记录」页展示；与 GET /direct-submit/history（手动出金）对称
// GET /api/tr/txns/inbound/history — queries the manual inbound-check (After Deposit Step B)
// submission history, for the "TR Records" page; symmetric with GET /direct-submit/history (manual outbound)
router.get('/txns/inbound/history', wrap(async req => {
  const { env, success, beneficiaryExternalUserId, limit, offset } = req.query;
  const filter = { env, success, beneficiaryExternalUserId };
  const [items, total] = await Promise.all([
    inboundCheckSubmission.listSubmissions({ ...filter, limit: limit ? parseInt(limit) : 50, offset }),
    inboundCheckSubmission.countSubmissions(filter),
  ]);
  return { items, total };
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
  const localOut = await directSubmission.resolveKytTxnId(txnId, env);
  if (localOut) return localOut;

  // 手动入金检查（Step B）自己生成的内部 txnId 是 manual_in_<timestamp>，与直接提交（手动出金）
  // 的 direct_<timestamp> 分属不同表——两边都查一遍，覆盖手动出/入金两个入口
  // Manual inbound check (Step B)'s own internally-generated txnId is manual_in_<timestamp>, kept in
  // a separate table from direct-submit (manual outbound)'s direct_<timestamp> — both are checked
  // here, covering both the manual outbound and inbound entry points
  const localIn = await inboundCheckSubmission.resolveKytTxnId(txnId, env);
  if (localIn) return localIn;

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
  withResolvedCredential(req, req.query.env, async (resolvedEnv) =>
    sumsubGet(`/resources/kyt/txns/${encodeURIComponent(await resolveTxnId(req.params.txnId, resolvedEnv))}`, resolvedEnv)
  )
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
router.get('/txns/:txnId/status', wrap(async req => withResolvedCredential(req, req.query.env, async (resolvedEnv) => {
  const kytTxnId = await resolveTxnId(req.params.txnId, resolvedEnv);
  const detail = await sumsubGet(`/resources/kyt/txns/${encodeURIComponent(kytTxnId)}`, resolvedEnv);
  const txn = detail?.list?.items?.[0] || detail;
  if (!txn?.id) throw new Error('Transaction not found');
  const result = {
    id: txn.id,
    reviewStatus: txn.review?.reviewStatus ?? null,
    reviewAnswer: txn.review?.reviewResult?.reviewAnswer ?? null,
    score: txn.score ?? null,
    txnInactive: txn.txnInactive ?? null,
  };
  await trStatusEvents.record({
    kytTxnId: txn.id, txnId: req.params.txnId, env: resolvedEnv,
    eventType: 'status_query', reviewStatus: result.reviewStatus, reviewAnswer: result.reviewAnswer,
    rawPayload: result,
  });
  return result;
})));

// POST /api/tr/txns/:txnId/approve — 人工审批通过一笔 onHold 的 Travel Rule 交易（reviewAnswer=GREEN）
// POST /api/tr/txns/:txnId/approve — manually approves an onHold Travel Rule transaction (reviewAnswer=GREEN)
// 对应 Sumsub 官方文档 Approve and reject transaction，合规人员可跳过 Dashboard 直接处理
// Maps to Sumsub's official Approve and reject transaction doc — lets compliance staff act without the Dashboard
// https://docs.sumsub.com/reference/approve-and-reject-transaction
router.post('/txns/:txnId/approve', wrap(async req => {
  const env = req.query.env || req.body?.env;
  return withResolvedCredential(req, env, async (resolvedEnv) => {
    const kytTxnId = await resolveTxnId(req.params.txnId, resolvedEnv);
    const result = await trService.reviewKytTransaction(kytTxnId, 'GREEN', resolvedEnv);
    await trStatusEvents.record({
      kytTxnId, txnId: req.params.txnId, env: resolvedEnv,
      eventType: 'approve', reviewAnswer: 'GREEN', rawPayload: result,
    });
    return result;
  });
}));

// POST /api/tr/txns/:txnId/reject — 人工拒绝一笔 onHold 的 Travel Rule 交易（reviewAnswer=RED）
// POST /api/tr/txns/:txnId/reject — manually rejects an onHold Travel Rule transaction (reviewAnswer=RED)
router.post('/txns/:txnId/reject', wrap(async req => {
  const env = req.query.env || req.body?.env;
  return withResolvedCredential(req, env, async (resolvedEnv) => {
    const kytTxnId = await resolveTxnId(req.params.txnId, resolvedEnv);
    const result = await trService.reviewKytTransaction(kytTxnId, 'RED', resolvedEnv);
    await trStatusEvents.record({
      kytTxnId, txnId: req.params.txnId, env: resolvedEnv,
      eventType: 'reject', reviewAnswer: 'RED', rawPayload: result,
    });
    return result;
  });
}));

// POST /api/tr/txns/:txnId/websdk-link — 为 onHold 交易生成外部 WebSDK 验证链接（降级方案）
// POST /api/tr/txns/:txnId/websdk-link — generates an external WebSDK verification link for an onHold transaction (the downgrade fallback)
// 对应知识库"方式二"：优先按 Unhosted Wallet 验证流程读取交易详情里的
// scoringResult.applicantActions[0].applicantActionId → 查 Action 详情取其 review.levelName
// （与 unhosted-wallet-service.js 的自动化路径一致）；查不到 action（例如 onHold 原因并非需要
// 用户操作，或该字段本身不存在）时，退回通用 Permalink 方式（generateSdkPermalink），
// levelName 使用调用方指定值或项目默认 Travel Rule level。
// Maps to knowledge-base "Method 2": prefers reading
// scoringResult.applicantActions[0].applicantActionId from the transaction detail (per the
// Unhosted Wallet verification flow) → fetches the Action detail for its review.levelName (same
// path as unhosted-wallet-service.js's automated flow); when no action is found (e.g. the onHold
// reason doesn't require user action, or the field is simply absent), falls back to the generic
// Permalink approach (generateSdkPermalink), using the caller-supplied levelName or the project's
// default Travel Rule level.
router.post('/txns/:txnId/websdk-link', wrap(async req => {
  const env = req.query.env || req.body?.env;
  return withResolvedCredential(req, env, async (resolvedEnv) => {
    const kytTxnId = await resolveTxnId(req.params.txnId, resolvedEnv);
    const detail = await trService.getKytTransaction(kytTxnId, resolvedEnv);
    const externalUserId = detail?.externalUserId || detail?.applicantId;
    if (!externalUserId) throw new Error('无法从交易详情解析 externalUserId，无法生成 WebSDK 链接');

    // applicantActionId/externalActionId 均来自同一笔交易详情的 scoringResult.applicantActions[0]——
    // 前者用于查 Action 详情拿 review.levelName，后者是官方文档要求随生成链接请求一并传入的字段，
    // 用来把生成的链接与这笔交易已存在的待处理 action 关联起来（而不是凭 levelName+userId 另起一个
    // 不相关的验证会话）；两者必须来自同一个 action 对象，不能只取其一
    // applicantActionId/externalActionId both come from the same transaction detail's
    // scoringResult.applicantActions[0] — the former is used to fetch the Action detail for its
    // review.levelName, the latter is the field the official docs require alongside the link-generation
    // request, tying the generated link back to this transaction's existing pending action (rather than
    // starting an unrelated new verification session keyed only on levelName+userId); both must come
    // from the same action object, not just one or the other
    const applicantAction   = detail?.scoringResult?.applicantActions?.[0];
    const applicantActionId = applicantAction?.applicantActionId;
    const externalActionId  = applicantAction?.externalActionId;
    let levelName;
    let viaAction = false;
    if (applicantActionId) {
      try {
        const action = await trService.getApplicantAction(applicantActionId, resolvedEnv);
        if (action?.review?.levelName) { levelName = action.review.levelName; viaAction = true; }
      } catch (e) {
        console.warn('[TR Route] 获取 applicantAction 详情失败，回退通用 Permalink 方式:', e?.response?.data || e.message);
      }
    }
    levelName = levelName || req.body?.levelName || await levelSettings.getTrLevelName();

    const linkData = viaAction
      ? await trService.generateWebSDKLink({ levelName, externalUserId, externalActionId, ttlInSecs: req.body?.ttlInSecs }, resolvedEnv)
      : await trService.generateSdkPermalink({ levelName, userId: externalUserId, ttlInSecs: req.body?.ttlInSecs }, resolvedEnv);

    await trStatusEvents.record({
      kytTxnId, txnId: req.params.txnId, env: resolvedEnv,
      eventType: 'websdk_link', rawPayload: { ...linkData, levelName, externalUserId, externalActionId, viaAction },
    });
    return { ...linkData, levelName, externalUserId, externalActionId };
  });
}));

// GET /api/tr/txns/:txnId/status-history — 查询本地记录的状态事件历史（webhook/查询/审批/拒绝/WebSDK链接生成）
// GET /api/tr/txns/:txnId/status-history — queries the locally recorded status-event history (webhook/query/approve/reject/WebSDK link generation)
router.get('/txns/:txnId/status-history', wrap(async req => withResolvedCredential(req, req.query.env, async (resolvedEnv) => {
  const kytTxnId = await resolveTxnId(req.params.txnId, resolvedEnv);
  const items = await trStatusEvents.listByTxn({
    kytTxnId, txnId: req.params.txnId,
    limit: req.query.limit ? parseInt(req.query.limit) : 50,
  });
  return { items };
})));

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
  return withResolvedCredential(req, env, async (resolvedEnv) => {
    const kytTxnId = await resolveTxnId(req.params.txnId, resolvedEnv);
    const result = await sumsubPost(`/resources/api/tr/${encodeURIComponent(kytTxnId)}/cancel`, {}, resolvedEnv);
    // 取消不是 webhook 推来的，是这次调用成功那一刻才知道——查一次交易详情供通知邮件展示，
    // 查询失败不影响取消本身已经成功这个事实，只是通知邮件里的字段会缺失
    // Cancellation isn't pushed via webhook — we only know the instant this call succeeds. Fetches
    // the transaction detail for the notification email's display fields; a fetch failure doesn't
    // affect the fact that the cancellation itself already succeeded, it just leaves those fields blank
    let record = null;
    try {
      record = await trService.getKytTransaction(kytTxnId, resolvedEnv);
    } catch (e) {
      console.warn(`[TR Route] 取消后查询交易详情失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
    }
    await trApplicationNotify.notifyCancelled(kytTxnId, record, resolvedEnv);
    return result;
  });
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
  return withResolvedCredential(req, env, async (resolvedEnv) => {
    const kytTxnId = await resolveTxnId(req.params.txnId, resolvedEnv);
    const result = await sumsubPatch(`/resources/kyt/txns/${encodeURIComponent(kytTxnId)}/data/info`, { paymentTxnId }, resolvedEnv);
    // 完成通知邮件——只对出金生效，方向判断在 tr-completion-notify-service.js 内部完成；
    // 这里覆盖的正是"手动出金"没有自动回传机制、只能靠这个手动补录接口事后补上哈希的场景
    // Completion notification email — outbound-only, direction check happens inside
    // tr-completion-notify-service.js; this is exactly the path that covers "manual outbound"
    // submissions, which have no automated sync-back and can only get their hash backfilled via this
    // manual endpoint after the fact
    await trCompletionNotify.notifyIfOutboundCompleted(kytTxnId, resolvedEnv);
    return result;
  });
}));

// ── Sumsub Webhook 接收 ──────────────────────────────────
// Sumsub webhook receiver
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body));

    const sig = req.headers['x-payload-digest'];
    // payload 需要先解析出来才能读 clientId/sandboxMode（多租户凭证场景下用它俩精确定位该用哪条
    // 凭证的 webhookSecret 验签），HMAC 校验本身仍然对 rawBody 原始字节做，提前 JSON.parse 只是
    // "偷看"一眼字段，不影响验签安全性。
    // The payload has to be parsed first to read clientId/sandboxMode (used in the multi-tenant
    // credential case to pinpoint exactly which credential's webhookSecret to verify against); the
    // HMAC check itself still runs against the raw rawBody bytes — parsing early only "peeks" at a
    // field, it doesn't weaken verification.
    const payload = JSON.parse(rawBody.toString());
    const clientId = payload.clientId || null;

    // Sumsub 官方 webhook payload 自带 sandboxMode 布尔字段（true=沙盒、false=生产），直接标识
    // 这条事件产自哪个环境的账号——不再需要像旧版本那样把 clientId 名下所有 env 的凭证都取出来
    // 挨个试 webhookSecret 才能猜出是哪个环境（见 sumsub-credential-resolver.js 同批调整的用户
    // 约定，2026-08-08）。按 (clientId, sandboxMode→env) 直接精确查一条凭证，webhookSecret 对不上
    // 就是没匹配，不再有"试出来"的模糊地带。
    // Sumsub's official webhook payload carries a sandboxMode boolean (true=sandbox,
    // false=production), directly identifying which environment's account this event came from —
    // no longer needing to pull every credential registered under that clientId across both envs
    // and try each one's webhookSecret to guess (see the header comment on
    // sumsub-credential-resolver.js from the same user-confirmed rule change, 2026-08-08). Looks up
    // exactly one credential by (clientId, sandboxMode->env); a webhookSecret mismatch is simply no
    // match, no more "guessed it by trial" gray area.
    let matchedCredential = null;
    if (clientId && typeof payload.sandboxMode === 'boolean') {
      const envName = payload.sandboxMode ? 'sandbox' : 'production';
      const cred = await sumsubCredentialService.resolveForClientEnv(clientId, envName);
      if (cred?.webhookSecret && sig && verifySumsubSignature(rawBody, sig, cred.webhookSecret)) {
        matchedCredential = cred;
      }
    }

    if (matchedCredential) {
      console.log(`[TR Webhook] 按 clientId="${clientId}" sandboxMode=${payload.sandboxMode} 精确命中凭证 (env=${matchedCredential.env})，签名验证通过 ✅`);
    } else {
      // 未带 clientId/sandboxMode、该 (clientId, env) 未登记凭证、或 webhookSecret 对不上 → 一律拒绝。
      // 2026-08-20：删除此前"退回全局两个静态 secret 兜底、两个都没配置就跳过校验"的逃生舱——
      // 那两个静态 secret 是多租户凭证体系上线前的开发期变量，用户已确认正式环境不应再依赖它们
      // 兜底；生产环境实际收到的 Sumsub webhook payload 已确认携带 clientId，故此处不再做"扫描
      // 全部已注册凭证"式的宽松兜底，严格要求 clientId+sandboxMode 精确匹配。
      // No clientId/sandboxMode, no credential registered for that (clientId, env), or a
      // webhookSecret mismatch -> reject outright. 2026-08-20: removed the previous escape hatch
      // that fell back to two global static secrets (and skipped verification entirely when neither
      // was configured) — those static secrets were dev-era scaffolding predating the multi-tenant
      // credential system; the user confirmed production should no longer rely on them, and
      // confirmed production Sumsub webhook payloads do carry clientId, so this now strictly
      // requires an exact clientId+sandboxMode match rather than scanning every registered credential.
      console.warn(`[TR Webhook] 未能定位到匹配的已注册 Sumsub 凭证或签名验证失败，拒绝处理 (clientId=${clientId || '(none)'}, sandboxMode=${payload.sandboxMode})`);
      return res.status(403).json({ error: 'No matching registered credential or invalid signature' });
    }

    trEventLog.add({ ...payload, _receivedAt: new Date().toISOString() });

    console.log('[TR Webhook] 接收成功:', payload.type, payload.kytTxnId || '');
    res.json({ success: true });  // 立即响应，异步处理后续逻辑 / respond immediately, process the rest of the logic asynchronously

    // TR 状态变更 → 驱动 Fireblocks 冻结/解冻
    // TR status change → drives Fireblocks freeze/unfreeze
    // matchedCredential 命中时用它的 env（并在 requestContext 里绑定 clientId，供本次处理链路里
    // 所有出站 Sumsub 调用——如 unhostedWalletService 拉取交易详情/生成 WebSDK 链接——自动使用
    // 对应租户的凭证）；未命中（未配置多租户凭证，或 payload 没有 clientId）时保持改造前的行为，
    // 退回 config.sumsub.defaultEnv，与项目里其它无法判断环境来源的场景一致。
    // When matchedCredential resolves, use its env (and bind clientId in requestContext so every
    // outbound Sumsub call in this processing chain — e.g. unhostedWalletService fetching
    // transaction details / generating a WebSDK link — automatically uses that tenant's
    // credential); when unmatched (no multi-tenant credential configured, or the payload carries
    // no clientId), behavior is unchanged from before this feature — falls back to
    // config.sumsub.defaultEnv, consistent with other spots in the project that can't otherwise
    // determine the environment.
    const envName = matchedCredential ? matchedCredential.env : config.sumsub.defaultEnv;
    if (matchedCredential) await sumsubClient.ensureDynamicCredential(matchedCredential.clientId, matchedCredential.env);

    await requestContext.runWithClientId(matchedCredential?.clientId, () => handleTrWebhookPayload(payload, envName));
  } catch (e) {
    console.error('[TR Webhook] 异常:', e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

async function handleTrWebhookPayload(payload, envName) {
  const trType = payload.type || '';

  // 所有带 kytTxnId 的 TR 相关 webhook 都落一条状态记录（无论具体走哪个分支处理），
  // 供 GET /api/tr/txns/:txnId/status-history 汇总展示，与下方的具体业务处理并列、互不影响
  // Every TR-related webhook carrying a kytTxnId gets a status-event row (regardless of which
  // branch below handles it), feeding GET /api/tr/txns/:txnId/status-history; runs alongside the
  // specific business handling below without affecting it
  // 供本函数末尾各 notifyXxx() 调用复用，避免同一个 kytTxnId 在同一次 webhook 处理里被
  // getKytTransaction() 查两次——见下面 if 块内的赋值
  // Reused by the notifyXxx() calls further down in this function, avoiding a second
  // getKytTransaction() call for the same kytTxnId within one webhook's processing — see the
  // assignment inside the if block below
  let trDetail = null;
  if (payload.kytTxnId) {
    // "TR实时监控"面板需要每条事件都带上 direction + travelRuleInfo.status 子状态——这两个字段
    // 都不在 webhook payload 本身里，需要额外查一次交易详情（GET /resources/kyt/txns/{id}/one）。
    // 独立的一次查询，不复用下面分支各自的查询结果（各分支查询时机/条件不同，见各自注释），
    // 失败静默降级（该笔记录这两个字段留空，不影响其余字段落库，也不影响下方业务处理）。
    // The "TR real-time monitor" panel needs every event to carry direction + the
    // travelRuleInfo.status sub-status — neither is in the webhook payload itself, both require an
    // extra transaction-detail fetch. A standalone query, not reused from the branch-specific
    // queries below (different timing/conditions per branch, see their own comments); fails
    // silently (this row's two fields are left blank, doesn't affect the rest of the row or the
    // business handling below).
    let direction = null, travelRuleStatus = null;
    try {
      trDetail = await trService.getKytTransaction(payload.kytTxnId, envName);
      direction = trDetail?.data?.info?.direction || null;
      travelRuleStatus = trDetail?.travelRuleInfo?.status || null;
    } catch (e) {
      console.warn(`[TR Webhook] 监控面板补充字段查询失败 (kytTxnId=${payload.kytTxnId}):`, e?.response?.data || e.message);
    }
    await trStatusEvents.record({
      kytTxnId: payload.kytTxnId, env: envName,
      eventType: 'webhook', webhookType: trType, reviewStatus: trType,
      reviewAnswer: trType === 'applicantKytTxnApproved' ? 'GREEN'
                   : trType === 'applicantKytTxnRejected' ? 'RED' : null,
      rawPayload: payload,
      applicantId: payload.applicantId || null,
      fbTxnId: payload.kytDataTxnId || null,
      direction, travelRuleStatus,
    });
  }

  if (trType === 'applicantKytTxnApproved' || trType === 'applicantKytTxnRejected') {
    await freezeCoordinator.handleTrStatusChange(payload);
    // 记录 travelRuleInfo.status 子状态（completed / counterpartyMismatchedData /
    // counterpartyVaspNotFound / ...），供运营在事件面板直接看到"能不能入账、下一步做什么"，
    // 与上面解冻/保持冻结的决策并列执行、互不影响（只记录展示，不参与决策，见该函数头部注释）
    // Records the travelRuleInfo.status sub-status (completed / counterpartyMismatchedData /
    // counterpartyVaspNotFound / ...), so staff can see "can this be credited, what's next"
    // directly in the event panel — runs alongside the unfreeze-or-stay-frozen decision above
    // without affecting it (record + display only, not part of the decision — see the function's
    // header comment)
    await freezeCoordinator.recordTravelRuleOutcome(payload, envName);
    // 出金自动化场景1的结果通知（步骤5）——按 kytTxnId 命中该场景登记的事件才处理，未命中忽略
    // Outbound automation scenario 1's outcome notification (step 5) — only processed when kytTxnId
    // matches an event registered by this scenario, ignored otherwise
    await companyOutboundService.handleKytOutcome(payload);
    // tr_status 回写——不管出金还是入金，前端交易列表这一列在审核完成后都应该反映真实结果，
    // 而不是停留在提交时的初始值。出金侧（场景1 company_auto_submit + 通用分支1 direct_submit）
    // 从来不会进 freeze-coordinator 那套 freeze-store 流程，本来就没人回填；入金侧虽然会走
    // freeze-coordinator 的解冻/子状态记录，但那条链路只写 frozen/unfrozen_at/travel_rule_status
    // 这几个字段（见 recordTravelRuleOutcome），从不碰 tr_status 本身——之前这里限定只对
    // direction='out' 回填，是想着"入金已经有 frozen 状态表达"，但 frozen 只是"有没有解冻"的
    // 二元状态，不等于 TR 状态列本身，实测入金交易解冻+完成之后 tr_status 依然显示 created，
    // 跟出金当初的问题是同一类现象。这里按 kytTxnId 反查交易行，不再区分方向，两边都回填。
    // tr_status backfill — regardless of outbound or inbound, the frontend transaction list's TR
    // status column should reflect the real review outcome once available, not stay stuck at its
    // submission-time initial value. The outbound side (Scenario 1's company_auto_submit and the
    // generic Branch 1's direct_submit) never goes through freeze-coordinator's freeze-store flow at
    // all, so nothing ever backfilled it there; the inbound side does go through
    // freeze-coordinator's unfreeze/sub-status recording, but that chain only writes
    // frozen/unfrozen_at/travel_rule_status (see recordTravelRuleOutcome), never touching tr_status
    // itself — this used to be restricted to direction='out' on the theory that inbound already had
    // `frozen` to express state, but `frozen` is just a binary "has it been released" flag, not the
    // TR status column itself; confirmed in practice that an inbound transaction that unfroze and
    // completed still showed tr_status=created, the same class of gap outbound originally had. Looks
    // up the transaction row by kytTxnId here and backfills both directions, no longer direction-gated.
    try {
      const fbTxn = await fbTxnPersist.findByTrTxnId(payload.kytTxnId);
      if (fbTxn) {
        await fbTxnPersist.updateFreezeState(fbTxn.txn_id, {
          trStatus: trType === 'applicantKytTxnApproved' ? 'approved' : 'rejected',
        });
      }
    } catch (e) {
      console.warn('[TR Webhook] tr_status 回填失败:', e.message);
    }
    if (trType === 'applicantKytTxnApproved') {
      // 出金分支2（WebSDK）审核通过 → 拉取完整 KYT 记录，捕获受益人身份 + 对方 VASP，
      // Outbound Branch 2 (WebSDK) approved → fetch the full KYT record, capture the beneficiary identity + counterparty VASP,
      // 写入数据库供下次同一 (applicant, 对方钱包) 命中新分支1（全自动）
      // and write it to the database so the next transaction with the same (applicant, counterparty wallet) hits the new Branch 1 (fully automated)
      await counterpartyCapture.handleApplicantKytTxnApprovedWebhook(payload);
      await trApplicationNotify.notifyApproved(payload, trDetail, envName);
    } else {
      await trApplicationNotify.notifyRejected(payload, trDetail, envName);
    }
  } else if (trType === 'applicantKytOnHold') {
    // 交易被挂起，需人工审核（入金预检 Step 4 交叉核对结果之一）——保持冻结，标记待人工处理
    // Transaction put on hold, needs manual review (one possible outcome of the inbound precheck's
    // Step 4 cross-validation) — stays frozen, marked pending manual handling
    await freezeCoordinator.handleTrStatusChange(payload);
    await freezeCoordinator.recordTravelRuleOutcome(payload, envName);
    // 出金 Unhosted Wallet 挂起——按 kytTxnId 命中"我方出金交易因 Unhosted Wallet 被挂起"才处理
    // （内部先取交易详情判断，未命中直接返回），与上面两个 on-hold 处理并列执行、互不干扰
    // Outbound Unhosted Wallet hold — only processed when the kytTxnId matches "our outbound
    // transaction put on hold due to an Unhosted Wallet" (fetches the transaction detail
    // internally first to decide, returns immediately on no match), running alongside the two
    // on-hold handlers above without interfering
    await unhostedWalletService.handleOnHold(payload, envName);
    await trApplicationNotify.notifyOnHold(payload, trDetail, envName);
  } else if (trType === 'applicantKytTxnDataChanged') {
    // 交易数据发生变更 —— 此前仅用于刷新 F-19 对手方预检记录的钱包快照，该流程已于 2026-09-23
    // 停用（见 fireblocks-transaction-service.js 入金段的说明），这里不再有需要处理的事，只记日志
    // Transaction data changed — previously only refreshed the wallet snapshot on an F-19
    // counterparty precheck row; that flow was retired on 2026-09-23 (see the inbound section of
    // fireblocks-transaction-service.js), so there is nothing to do here beyond logging
    console.log(`[TR Webhook] 交易数据变更 (kytTxnId=${payload.kytTxnId})`);
  } else if (trType === 'applicantKytTxnAwaitingUser') {
    console.log(`[TR Webhook] TR 等待对方 VASP 响应 (kytTxnId=${payload.kytTxnId})，交易保持冻结`);
    // 这个事件本身不影响冻结决策（保持冻结），但对应 travelRuleInfo.status='awaitingCounterparty'，
    // 同样记录下来供运营在面板上看到"⏳ 暂缓入账，等待对手方响应"，而不是完全没有状态展示
    // This event doesn't itself affect the freeze decision (stays frozen), but corresponds to
    // travelRuleInfo.status='awaitingCounterparty' — recorded the same way so staff see "⏳ hold,
    // awaiting counterparty response" in the panel instead of no status at all
    await freezeCoordinator.recordTravelRuleOutcome(payload, envName);
    // 内部通知：awaitingUser（例如对手方 VASP 找不到）只发给完成通知邮箱，不发给本公司客户或对手方，有补救链接就带上
    // （见 tr-application-notify-service.js 的 notifyAwaitingUser）。此前这个事件只记日志，不发任何邮件。
    // Internal notice: awaitingUser (e.g. counterparty VASP not found) goes only to the completion mailbox, never
    // to the company client or the counterparty, with a remediation link when one exists (see notifyAwaitingUser
    // in tr-application-notify-service.js). This event used to only log, sending no email at all.
    await trApplicationNotify.notifyAwaitingUser(payload, trDetail, envName);
  } else if (trType === 'applicantCreated') {
    // Applicant 创建确认 → 登记表 PostgreSQL 持久化流程的第一个条件（见 applicant-persistence-service.js）
    // Applicant creation confirmed → the first condition of the registration-table PostgreSQL persistence flow (see applicant-persistence-service.js)
    await applicantPersist.handleApplicantCreatedWebhook(payload);
  } else if (trType === 'applicantReviewed') {
    // Applicant 审核结果 → 登记表 PostgreSQL 持久化流程的第二个条件（仅 GREEN 才写入）
    // Applicant review result → the second condition of the registration-table PostgreSQL persistence flow (only written when GREEN)
    await applicantPersist.handleApplicantReviewedWebhook(payload);
    // 出金自动化场景1：命中本场景登记的公司客户才更新 kyb_status，未命中忽略，与上面的
    // applicantPersist 处理并列执行、互不干扰
    // Outbound automation scenario 1: only updates kyb_status when it matches a company client
    // registered in this scenario, ignored otherwise — runs alongside the applicantPersist handling
    // above without interfering with it
    await companyClientService.handleApplicantReviewedWebhook(payload);
  } else if (trType === 'applicantKytTxnCreated') {
    // 出金分支2（WebSDK）场景下，Sumsub KYT 记录此时才真正生成 → 补全链上哈希回传所需的 kytTxnId，
    // In the outbound Branch 2 (WebSDK) scenario, the Sumsub KYT record is only actually generated at this point → fill in the kytTxnId needed for the on-chain hash callback,
    // 同时补全受益人档案捕获所需的 kytTxnId，以及入金 After-Deposit 冻结记录所需的 kytTxnId
    // （三者并列执行，互不干扰；各自内部在同一 applicantId 下有多条并发待定记录时都会做消歧，
    // 见 pending-store-utils.js 头部注释）
    // and also fill in the kytTxnId needed for beneficiary profile capture, and the kytTxnId needed
    // for the inbound After-Deposit freeze record (all three run in parallel, independent of each
    // other; each internally disambiguates when multiple concurrent pending entries exist under the
    // same applicantId, see the header comment in pending-store-utils.js)
    await trHashSync.handleApplicantKytTxnCreatedWebhook(payload, envName);
    await counterpartyCapture.handleApplicantKytTxnCreatedWebhook(payload, envName);
    await freezeCoordinator.handleApplicantKytTxnCreatedWebhook(payload, envName);
    await trApplicationNotify.notifyCreated(payload, trDetail, envName);
    // 2026-09-23：此处原本还会调用 incomingTransfer.handleApplicantKytTxnCreated()，把所有
    // "判定为非本系统自主提交"的记录登记成 F-19 对手方预检。该流程已停用并整体移除——它与入金
    // After Deposit 主动查询（trService.findInboundTxn）功能重叠，却因为登记入口不校验方向而把
    // 出金记录也收进预检表，造成过真实入金被误冻结。详见 fireblocks-transaction-service.js 入金段。
    // 2026-09-23: this used to also call incomingTransfer.handleApplicantKytTxnCreated(), registering
    // every record judged "not self-initiated" as an F-19 counterparty precheck. That flow has been
    // retired and removed — it duplicated what the inbound After Deposit active lookup
    // (trService.findInboundTxn) already does, while its registration path never checked direction,
    // pulling outbound records into the precheck table and causing a real deposit to be wrongly
    // frozen. See the inbound section of fireblocks-transaction-service.js.
  }
}

// GET /api/tr/webhook/recent — 前端轮询最新事件
// GET /api/tr/webhook/recent — frontend polls for the latest events
router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: trEventLog.recent(20) });
});

// GET /api/tr/status-events — "TR实时监控"面板：跨交易分页浏览全量状态事件流（每条 webhook
// 落一条独立记录，不覆盖，见 trStatusEvents.record() 头部注释），支持按方向/webhook类型/各类ID筛选。
// GET /api/tr/status-events — "TR real-time monitor" panel: cross-transaction paginated browsing of
// the full status-event stream (every webhook gets its own row, never overwritten — see the header
// comment on trStatusEvents.record()), filterable by direction/webhook type/various IDs.
router.get('/status-events', wrap(async req => {
  const { direction, webhookType, kytTxnId, applicantId, fbTxnId, txnId, env, limit, offset } = req.query;
  return trStatusEvents.listFiltered({
    direction, webhookType, kytTxnId, applicantId, fbTxnId, txnId, env,
    limit: limit ? parseInt(limit) : 50, offset: offset ? parseInt(offset) : 0,
  });
}));

module.exports = router;
