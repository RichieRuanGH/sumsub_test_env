'use strict';
/**
 * 交易对手地址簿路由
 * Counterparty address book routes
 * 路由前缀：/api/counterparties（挂载于 index.js）
 * Route prefix: /api/counterparties (mounted in index.js)
 *
 * 独立模块：只依赖 services/counterparty-directory-service.js，
 * 不改动、不依赖任何现有 /api/tr、/api/fireblocks、/api/company-clients 路由或业务逻辑。
 * Standalone module: only depends on services/counterparty-directory-service.js — does not
 * modify or depend on any existing /api/tr, /api/fireblocks, /api/company-clients routes or
 * business logic.
 */
const express = require('express');
const directoryService = require('../services/counterparty-directory-service');
const credentialResolver = require('../services/sumsub-credential-resolver');
const workspaceService = require('../services/fireblocks-workspace-service');
const companyClientPersist = require('../services/company-client-persistence-service');
const requestContext = require('../services/sumsub-request-context');
const config = require('../config');
const inboundWhitelist = require('../services/inbound-whitelist-service');

const router = express.Router();

function wrap(fn) {
  return async (req, res) => {
    try {
      res.json({ success: true, data: await fn(req) });
    } catch (e) {
      const err = e?.response?.data || e.message;
      console.error('[Counterparty Directory Route]', err);
      res.status(500).json({ success: false, error: err });
    }
  };
}

// POST /api/counterparties — 新增对手方地址簿条目
// POST /api/counterparties — creates a counterparty directory entry
// body: { label?, counterpartyType, counterpartyInfo, walletAddress, currencyCode?, cryptoChain?,
//         vaspInternalId?, fireblocksWorkspaceId?, companyClientId?, topBarCredentialId?, notes?,
//         ceo?: { firstName, firstNameEn?, lastName, lastNameEn? }  // 选填，仅 company 类型有意义，nameType 固定为 birthName / optional, only meaningful for company type, nameType fixed to birthName }
//
// 本表不涉及任何 Sumsub API 调用（纯本地表 CRUD），不需要 tr-routes.js/company-client-routes.js
// 那套 ensureDynamicCredential 预热；这里复用 sumsub-credential-resolver.js 决定新条目该打上
// 哪个 env 标签——与手动/页面操作类事件统一以页面顶部凭证选择为准（2026-08-08 用户明确约定），
// 不再走表单内单独的 env 下拉框（旧字段 env 仍兼容接受，仅当解析不出凭证时作为兜底）。
// 2026-08-08 补充：仍然用 runWithClientId() 包一层写入调用——不是为了发 Sumsub 请求，而是让
// directoryService.createEntry() 内部能读到 requestContext.getCurrentClientId()，把这条新条目
// 打上租户标签，供 findEntryByWallet()/findVerifiedProfile() 做租户隔离匹配（见
// counterparty-directory-service.js 与 docker/init_counterparty_directory_client_id.sql）。
// This table never calls any Sumsub API (pure local-table CRUD), so it doesn't need the
// ensureDynamicCredential pre-warming used in tr-routes.js/company-client-routes.js — this reuses
// sumsub-credential-resolver.js to decide which env tag a new entry gets, consistent with the rule
// that manual/page-operated events are governed by the page's top-bar credential selection
// (user-confirmed, 2026-08-08), no longer a separate in-form env dropdown (the legacy env field is
// still accepted as a fallback when no credential resolves).
// Added 2026-08-08: still wraps the write call in runWithClientId() — not to make a Sumsub
// request, but so directoryService.createEntry() can read requestContext.getCurrentClientId()
// internally and tag the new entry with its tenant, for findEntryByWallet()/findVerifiedProfile()
// to use for tenant-isolated matching (see counterparty-directory-service.js and
// docker/init_counterparty_directory_client_id.sql).
router.post('/', wrap(async req => {
  const cred = await credentialResolver.resolveOutboundCredential({ topBarCredentialId: req.body.topBarCredentialId });
  const env = cred ? cred.env : (req.body.env || config.sumsub.defaultEnv);
  const create = async () => {
    const entry = await directoryService.createEntry({ ...req.body, env });
    // 管理员直接录入一条已确认且有对手方邮箱的条目：检查有没有入金交易在等这个地址（不等待结果）
    // An admin directly entered a Confirmed entry with a counterparty email: check for inbound transactions waiting on this address (not awaited)
    if (entry?.status === 'active' && entry.client_notify_email) inboundWhitelist.triggerAfterActivated(entry, 'admin_create');
    return entry;
  };
  return cred ? requestContext.runWithClientId(cred.clientId, create) : create();
}));

// GET /api/counterparties — 列表。不传 page 时行为不变（供各手动表单下拉框一次性加载全量候选项，
// 供各手动表单下拉框加载）；传 page 时走分页，响应体额外带 total/page/pageSize
// （供"📋 已录入的对手方"列表页使用，每页 20 条）。data 字段两种情况下都是当页/全量条目数组，
// 已有的下拉框调用方不用改代码。
// GET /api/counterparties — list. Without page, behavior is unchanged (loads the full candidate
// list in one shot for the manual forms' dropdowns); with page, runs paginated, with the response
// additionally carrying total/page/pageSize (used by the "Entered Counterparties" list page, 20 per
// page). The data field is the array of current-page/full items in both cases — existing dropdown
// callers don't need any code changes.
// query: workspaceId? companyClientId? type? env? q? status?(active|pending|all，默认 active / default active) limit? 或/or page?+pageSize?
router.get('/', async (req, res) => {
  try {
    const result = await directoryService.listEntries(req.query);
    if (Array.isArray(result)) {
      res.json({ success: true, data: result });
    } else {
      res.json({ success: true, data: result.items, total: result.total, page: result.page, pageSize: result.pageSize });
    }
  } catch (e) {
    const err = e?.response?.data || e.message;
    console.error('[Counterparty Directory Route]', err);
    res.status(500).json({ success: false, error: err });
  }
});

// GET /api/counterparties/lookups — 「已录入对手方管理」页表单下拉框用的精简数据：Workspace（id/备注名）
// 和本公司客户（id/名称）。只返回下拉框需要的字段——'counterparty_only' 角色的账号只被允许访问
// /api/counterparties/*，不能去调 /api/fireblocks、/api/company-clients 拿到完整配置，所以页面改走这里。
// 必须定义在 /:id 之前，否则 "lookups" 会被当成 id。
// GET /api/counterparties/lookups — slim dropdown data for the "Entered Counterparties" page's form:
// Workspaces (id/label) and company clients (id/name). Only the fields a dropdown needs — an account with
// the 'counterparty_only' role may only reach /api/counterparties/*, not /api/fireblocks or
// /api/company-clients with their full configuration, so the page goes through here instead. Must be
// defined before /:id, otherwise "lookups" would be taken as an id.
router.get('/lookups', wrap(async () => {
  const workspaces = workspaceService.list()
    .filter(w => !w.isDefault)
    .map(w => ({ id: w.id, label: w.label || null }));
  const clients = await companyClientPersist.listClients({ limit: 500 });
  const companyClients = clients.map(c => ({ id: c.id, name: c.company_info?.companyName || c.external_user_id }));
  return { workspaces, companyClients };
}));

// GET /api/counterparties/:id — 详情
router.get('/:id', wrap(async req => directoryService.getEntry(req.params.id)));

// PATCH /api/counterparties/:id — 编辑。markManual：实际改动了身份/同步字段时打上 manually_edited，
// 之后 Fireblocks 白名单同步不再覆盖这条记录（见 counterparty-directory-service.js 的 updateEntry()）
// PATCH /api/counterparties/:id — edit. markManual: flags manually_edited when identity/sync fields
// actually change, so later Fireblocks whitelist syncs no longer overwrite this row (see updateEntry()
// in counterparty-directory-service.js)
router.patch('/:id', wrap(async req => {
  const entry = await directoryService.updateEntry(req.params.id, req.body, { markManual: true });
  // 保存后条目是已确认且有对手方邮箱 → 把邮箱补到同白名单名称下还没邮箱的记录，并检查有没有入金交易在等这些地址
  // （幂等：只补空的、同一笔交易只恢复一次，所以每次保存都可以安全触发）
  // After saving, an entry that is Confirmed with a counterparty email -> copies the email to records under the same whitelist
  // name that have none, and checks for inbound transactions waiting on those addresses (idempotent: only empty ones are
  // filled and a given transaction is resumed once, so triggering on every save is safe)
  if (entry?.status === 'active' && entry.client_notify_email) inboundWhitelist.triggerAfterActivated(entry, 'admin_edit');
  return entry;
}));

// DELETE /api/counterparties/:id — 删除
router.delete('/:id', wrap(async req => {
  await directoryService.deleteEntry(req.params.id);
  return { deleted: true };
}));

module.exports = router;
