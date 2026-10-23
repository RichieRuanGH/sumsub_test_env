'use strict';
/**
 * 本公司客户管理 + 出金自动化监控路由（出金 Travel Rule 自动化场景1）
 * Company client management + outbound automation monitoring routes (outbound Travel Rule automation scenario 1)
 * 路由前缀：/api/company-clients（挂载于 index.js）
 * Route prefix: /api/company-clients (mounted in index.js)
 *
 * 独立模块：只依赖 services/company-client-service.js、services/automation-event-persistence-service.js，
 * 不改动、不依赖任何现有 /api/tr、/api/fireblocks、/api/wallet 路由或业务逻辑。
 * Standalone module: only depends on services/company-client-service.js and
 * services/automation-event-persistence-service.js — does not modify or depend on any existing
 * /api/tr, /api/fireblocks, /api/wallet routes or business logic.
 */
const express = require('express');
const companyClientService  = require('../services/company-client-service');
const automationEventPersist = require('../services/automation-event-persistence-service');
const trService = require('../services/travel-rule-service');
const credentialResolver = require('../services/sumsub-credential-resolver');
const sumsubClient = require('../services/sumsub-client');
const requestContext = require('../services/sumsub-request-context');

const router = express.Router();

function wrap(fn) {
  return async (req, res) => {
    try {
      res.json({ success: true, data: await fn(req) });
    } catch (e) {
      const err = e?.response?.data || e.message;
      console.error('[Company Client Route]', err);
      res.status(500).json({ success: false, error: err });
    }
  };
}

// 与 tr-routes.js 同款凭证解析封装（2026-08-08 用户明确约定：手动/页面操作事件一律以页面顶部
// 凭证选择为准），本文件独立复制一份而不是跨路由文件引用——与项目里其它小型 HTTP 层工具函数
// 的既有做法一致（保持各路由文件互不依赖，业务层的 sumsub-credential-resolver.js 才是共享的
// 那一层）。topBarCredentialId 可能来自 POST body，也可能来自 GET 的 query（如 /lookup/:id）。
// Same credential-resolution wrapper as tr-routes.js (user-confirmed rule, 2026-08-08: manual/
// page-operated events are always governed by the page's top-bar credential selection) —
// duplicated in this file rather than cross-imported from the routes layer, consistent with this
// project's existing convention for small HTTP-layer helpers (keeping route files independent of
// each other; the shared layer is sumsub-credential-resolver.js). topBarCredentialId may come from
// a POST body or a GET's query (e.g. /lookup/:id).
async function withResolvedCredential(req, fallbackEnv, fn) {
  const topBarCredentialId = req.body?.topBarCredentialId || req.query?.topBarCredentialId;
  const cred = await credentialResolver.resolveOutboundCredential({ topBarCredentialId });
  if (!cred) {
    // 2026-08-20：与 tr-routes.js 同步——不再退回 fn(fallbackEnv) 静默走静态 .env 凭证，
    // 改为直接报错，见该文件同名函数的注释。
    // 2026-08-20: kept in sync with tr-routes.js — no longer falls through to fn(fallbackEnv)
    // against the static .env credential, errors directly instead; see that file's same-named
    // function for the full rationale.
    throw new Error('未找到已注册的 Sumsub 凭证（页面顶部未选择凭证，且系统也未设置默认凭证），请先在"Sumsub 凭证管理"中登记');
  }

  await sumsubClient.ensureDynamicCredential(cred.clientId, cred.env);
  return requestContext.runWithClientId(cred.clientId, () => fn(cred.env));
}

// GET /api/company-clients/automation-events — 自动化事件监控列表（放在 /:id 之前，避免被误路由匹配为 id）
// GET /api/company-clients/automation-events — automation event monitoring list (placed before /:id to avoid being mis-matched as an id)
// query: matchStatus? trOutcome? companyClientId? workspaceId? limit? offset?
// 不套用 wrap()：既有"本公司客户管理"监控面板要求 data 是裸数组，套 wrap 只能把 total 也塞进
// data 里破坏这个约定；改为手写 res.json，data 保持数组不变，total 作为同级新增字段。
// Bypasses wrap(): the existing "Company Client Management" monitoring panel expects data to be a
// bare array — wrapping would force total into data too and break that contract. Hand-rolled
// res.json instead, keeping data an unchanged array with total as a new sibling field.
router.get('/automation-events', async (req, res) => {
  try {
    const { matchStatus, trOutcome, companyClientId, workspaceId, limit, offset } = req.query;
    const filter = { matchStatus, trOutcome, companyClientId, workspaceId };
    const [data, total] = await Promise.all([
      automationEventPersist.list({ ...filter, limit, offset }),
      automationEventPersist.count(filter),
    ]);
    res.json({ success: true, data, total });
  } catch (e) {
    const err = e?.response?.data || e.message;
    console.error('[Company Client Route]', err);
    res.status(500).json({ success: false, error: err });
  }
});

// POST /api/company-clients/websdk-link — 生成外部 WebSDK 链接（Permalink，本公司客户管理的附加步骤）
// POST /api/company-clients/websdk-link — generates an external WebSDK link (Permalink, an extra step after company client management)
// 放在 /:id 之前，避免被误路由匹配为 id（虽然本身是 POST，与 GET /:id 方法不同不会冲突，仍按惯例统一放前面）
// Placed before /:id to avoid being mis-matched as an id (though as a POST it wouldn't actually
// conflict with GET /:id's different method, kept up front by convention regardless)
// body: { userId（本系统 externalUserId）, levelName, ttlInSecs? }
router.post('/websdk-link', wrap(async req => {
  const { userId, levelName, ttlInSecs, env } = req.body;
  if (!userId)    throw new Error('userId is required');
  if (!levelName) throw new Error('levelName is required');
  return withResolvedCredential(req, env, (resolvedEnv) => trService.generateSdkPermalink({ userId, levelName, ttlInSecs }, resolvedEnv));
}));

// GET /api/company-clients/lookup/:applicantId — 按 applicantId 查询 Sumsub applicant 详情，
// 供"导入已有客户"功能预览确认（不写入任何数据）；放在 /:id 之前，避免路由歧义（虽然
// /lookup/:applicantId 是两段路径、/:id 是一段，Express 本身不会匹配混淆，仍按本文件一贯的
// 惯例统一放在前面）
// GET /api/company-clients/lookup/:applicantId — looks up a Sumsub applicant's detail by
// applicantId, for the "import existing client" feature to preview/confirm (writes nothing);
// placed before /:id to avoid route ambiguity (though /lookup/:applicantId being a two-segment
// path vs. /:id's one segment means Express wouldn't actually confuse them — kept up front per
// this file's usual convention regardless)
// query: env?
router.get('/lookup/:applicantId', wrap(async req =>
  withResolvedCredential(req, req.query.env, (resolvedEnv) => companyClientService.lookupApplicant(req.params.applicantId, resolvedEnv))
));

// POST /api/company-clients/import — 导入一个已存在的 Sumsub applicant 为本公司客户，跳过
// "调用 Sumsub 创建 applicant"这一步（区别于下面 POST /，见 importClient() 头部注释）
// POST /api/company-clients/import — imports an already-existing Sumsub applicant as a company
// client, skipping the "call Sumsub to create the applicant" step (as opposed to POST / below —
// see the header comment on importClient())
// body: { applicantId, fireblocksWorkspaceId, notifyEmail?, whitelistNotifyEmail?, env? }
router.post('/import', wrap(async req =>
  withResolvedCredential(req, req.body.env, (resolvedEnv) => companyClientService.importClient({ ...req.body, env: resolvedEnv }))
));

// POST /api/company-clients/ingest — "免 KYB 验证"添加：该企业已通过其它渠道完成验证，直接把
// 公司信息 + 已通过的验证结果一次性提交给 Sumsub，创建一个落地即为
// reviewStatus=completed/reviewAnswer=GREEN 的 applicant（区别于上面 POST /import，那个是
// "Sumsub 侧本来就已经有这个 applicant"；这个是"Sumsub 侧还没有，但我们要跳过它的审核流程直接
// 创建一个已通过的"）
// POST /api/company-clients/ingest — "KYB-exempt" add: the company has already completed
// verification elsewhere — submits the company info + an already-passed review result to Sumsub
// in one call, creating an applicant that lands as
// reviewStatus=completed/reviewAnswer=GREEN immediately (as opposed to POST /import above, which
// is for "Sumsub already has this applicant"; this one is "Sumsub doesn't have it yet, but we
// want to skip its review flow and create one that's already passed")
// body: { externalUserId, fireblocksWorkspaceId, levelName, companyName, country,
//         registrationNumber?, incorporatedOn?, type?, email?, phone?, website?, notifyEmail?, whitelistNotifyEmail?, env? }
// 字段对应 Sumsub 官方 "Import Applicant" 接口：POST
// /resources/applicants/-/ingestCompleted?levelName=<levelName>（见
// https://docs.sumsub.com/reference/import-applicant#overview）。levelName 必须是企业(KYB)专用
// 的 level（官方文档明确要求），同时也是后续 POST /api/company-clients/websdk-link 生成链接时
// 必须一致使用的值，因此在此处一并要求必填。
// Fields correspond to Sumsub's official "Import Applicant" endpoint: POST
// /resources/applicants/-/ingestCompleted?levelName=<levelName> (see
// https://docs.sumsub.com/reference/import-applicant#overview). levelName must be a company
// (KYB)-specific level (explicitly required by the official docs), and is also the exact value
// that must be reused when later generating a link via POST /api/company-clients/websdk-link,
// hence required here too.
router.post('/ingest', wrap(async req =>
  withResolvedCredential(req, req.body.env, (resolvedEnv) => companyClientService.ingestCompanyClient({ ...req.body, env: resolvedEnv }))
));

// POST /api/company-clients — 创建本公司客户 + 调 Sumsub 创建企业 applicant（步骤1/2）
// POST /api/company-clients — creates a company client + calls Sumsub to create the company applicant (steps 1/2)
// body: { externalUserId, fireblocksWorkspaceId, levelName, companyName, country, registrationNumber?, notifyEmail?, whitelistNotifyEmail?, env? }
// 字段对应 Sumsub 官方 "Create an applicant" KYB 接口：POST /resources/applicants?levelName=<levelName>,
// body { externalUserId, type: 'company', fixedInfo: { companyInfo: { companyName, registrationNumber?, country } } }
// （见 https://docs.sumsub.com/reference/autokyb-api-examples#request-example）。levelName 同时也是
// 后续 POST /api/company-clients/websdk-link 生成链接时必须一致使用的值，因此在此处一并要求必填。
// Fields correspond to Sumsub's official "Create an applicant" KYB endpoint:
// POST /resources/applicants?levelName=<levelName>, body { externalUserId, type: 'company',
// fixedInfo: { companyInfo: { companyName, registrationNumber?, country } } } (see
// https://docs.sumsub.com/reference/autokyb-api-examples#request-example). levelName is also the
// exact value that must be reused when later generating a link via POST
// /api/company-clients/websdk-link, hence required here too.
router.post('/', wrap(async req =>
  withResolvedCredential(req, req.body.env, (resolvedEnv) => companyClientService.createClient({ ...req.body, env: resolvedEnv }))
));

// GET /api/company-clients — 客户列表（管理面板 + 监控页下拉框用）
// GET /api/company-clients — client list (used by the management panel + monitoring page dropdown)
// query: env? status? limit?
router.get('/', wrap(async req => companyClientService.listClients(req.query)));

// GET /api/company-clients/:id — 客户详情
// GET /api/company-clients/:id — client detail
router.get('/:id', wrap(async req => companyClientService.getClient(req.params.id)));

// POST /api/company-clients/:id/refresh-kyb — 手动刷新 KYB 状态（直接查 Sumsub，不等 webhook）
// POST /api/company-clients/:id/refresh-kyb — manually refreshes KYB status (queries Sumsub directly, doesn't wait for the webhook)
// body: { env? }
router.post('/:id/refresh-kyb', wrap(async req =>
  withResolvedCredential(req, req.body?.env, (resolvedEnv) => companyClientService.refreshKybStatus(req.params.id, resolvedEnv))
));

// PATCH /api/company-clients/:id — 修改 notifyEmail / whitelistNotifyEmail / sourceKey / status / fireblocksWorkspaceId
// PATCH /api/company-clients/:id — updates notifyEmail / whitelistNotifyEmail / sourceKey / status / fireblocksWorkspaceId
router.patch('/:id', wrap(async req => companyClientService.updateClient(req.params.id, req.body)));

// DELETE /api/company-clients/:id — 硬删除，级联清理 Vault 绑定/自动化事件历史，解除地址簿关联
// （地址簿条目本身保留，见 deleteClient() 头部注释）；用户已确认接受这个删除语义（2026-08-07）
// DELETE /api/company-clients/:id — hard delete, cascading cleanup of Vault bindings/automation
// event history, unlinking (not deleting) directory entries — see the header comment on
// deleteClient() for the exact semantics; user confirmed accepting this delete behavior (2026-08-07)
router.delete('/:id', wrap(async req => {
  const deleted = await companyClientService.deleteClient(req.params.id);
  if (!deleted) throw new Error(`company client not found: ${req.params.id}`);
  return { deleted: true };
}));

// POST /api/company-clients/:id/vaults — 绑定 Vault/地址 + 触发 Sumsub payments 关联（步骤3"手动添加 payment"）
// POST /api/company-clients/:id/vaults — binds a Vault/address + triggers the Sumsub payments link (step 3 "manually add payment")
// body: { vaultAccountId?, address?, assetId?, currencyCode?, cryptoChain?, externalId?, env? }
router.post('/:id/vaults', wrap(async req =>
  withResolvedCredential(req, req.body.env, (resolvedEnv) => companyClientService.addVaultBinding(req.params.id, { ...req.body, env: resolvedEnv }))
));

// POST /api/company-clients/:id/vaults/bind-from-cache — 从 Vault 地址缓存批量选择绑定（步骤3的
// 第二种方式：不必逐条手填 vaultAccountId/地址/币种/链，直接从该客户 Workspace 已同步的缓存地址
// 里勾选一批一次性绑定，见 company-client-service.js 的 bindVaultAddressesFromCache()）
// POST /api/company-clients/:id/vaults/bind-from-cache — bulk-bind by selecting from the Vault
// address cache (a second way to do step 3: instead of manually filling in
// vaultAccountId/address/currency/chain one at a time, check off a batch of already-synced cached
// addresses for this client's Workspace and bind them all at once — see
// bindVaultAddressesFromCache() in company-client-service.js)
// body: { vaultAddressIds: number[], env? }
router.post('/:id/vaults/bind-from-cache', wrap(async req => {
  const { vaultAddressIds, env } = req.body;
  return withResolvedCredential(req, env, (resolvedEnv) => companyClientService.bindVaultAddressesFromCache(req.params.id, vaultAddressIds, resolvedEnv));
}));

// GET /api/company-clients/:id/vaults — 绑定列表
// GET /api/company-clients/:id/vaults — binding list
router.get('/:id/vaults', wrap(async req => companyClientService.listVaultBindings(req.params.id)));

// DELETE /api/company-clients/:id/vaults/:vaultId — 解绑
// DELETE /api/company-clients/:id/vaults/:vaultId — removes a binding
router.delete('/:id/vaults/:vaultId', wrap(async req => {
  await companyClientService.deleteVaultBinding(req.params.id, req.params.vaultId);
  return { deleted: true };
}));

module.exports = router;
