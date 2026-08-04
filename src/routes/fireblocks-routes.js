'use strict';
/**
 * Fireblocks Webhook 路由
 * Fireblocks webhook routes
 * 路由前缀：/api/fireblocks（挂载于 index.js）
 * Route prefix: /api/fireblocks (mounted in index.js)
 *
 * 本文件只负责 HTTP 层（解析请求、组装响应），业务逻辑全部委托给 services/*。
 * This file only handles the HTTP layer (parsing requests, assembling responses); all business logic is delegated to services/*.
 */
const express      = require('express');
const config        = require('../config');
const trService     = require('../services/travel-rule-service');
const notify         = require('../services/notification-service');
const freezeStore    = require('../services/freeze-store');
const fbEventLog     = require('../services/fb-event-log');
const txnService     = require('../services/fireblocks-transaction-service');
const trHashSync     = require('../services/tr-hash-sync-service');
const fbClient       = require('../services/fireblocks-client');
const workspaceService = require('../services/fireblocks-workspace-service');
const wsAlertLog     = require('../services/fb-workspace-alert-log');
const fbTxnPersist   = require('../services/fb-transaction-persistence-service');
const dbClient       = require('../services/db-client');
const vaultAddressService = require('../services/fireblocks-vault-address-service');
const whitelistAddressService = require('../services/fireblocks-whitelist-address-service');
const incomingReqPersist  = require('../services/incoming-request-persistence-service');
const incomingTransfer    = require('../services/incoming-transfer-service');
const balanceOps          = require('../services/balance-ops-service');
const { verifyFireblocksSignature, parseWebhookPayload } = require('../webhooks/fireblocks-signature');

const router = express.Router();

// 把 handleTransactionCreated 的结果落一条事件到 fbEventLog（真实 Webhook / 模拟测试共用）
// Record the result of handleTransactionCreated as an event in fbEventLog (shared by real webhook / mock test)
function recordEvent(result, env, source) {
  if (result.action === 'skipped') return;
  const applicantId = result.applicantId || result.sumsubApplicantId || null;
  const workspaceId = result.txnInfo?.workspaceId || null;
  fbEventLog.add({
    _receivedAt      : new Date().toISOString(),
    txnInfo          : result.txnInfo,
    action           : result.action,
    applicantId,
    trTxnId          : result.trTxnId     || null,
    trStatus         : result.trStatus    || null,
    frozen           : result.frozen      || false,
    frozenAt         : result.frozenAt    || null,
    sdkToken         : result.sdkToken    || null,
    emailSent        : result.emailSent   || false,
    emailTo          : result.emailTo     || null,
    // 事件所属的 Fireblocks workspace（来自 webhook payload 顶层 workspaceId），
    // 供 /freeze /unfreeze 手工接口在未显式传入 workspaceId 时反查使用的凭证
    // The Fireblocks workspace this event belongs to (from the webhook payload's top-level
    // workspaceId), used by the manual /freeze /unfreeze endpoints to look up which
    // credentials to use when workspaceId isn't explicitly passed
    workspaceId,
    // 命中已登记但未通过（未确认归属/被拒绝/仍待定）的预检记录后资金仍到账 —— 合规违规场景，
    // 前端需要醒目标红并提示人工确认解冻或放行（见 incoming-transfer-service.js 设计）
    // Funds arrived despite matching an already-registered but non-passing (unconfirmed/
    // rejected/still-pending) precheck record — a compliance-violation scenario the frontend must
    // highlight prominently and prompt for manual unfreeze/release confirmation
    complianceFlag   : result.complianceFlag || false,
    env,
    source,
  });

  // 持久化到数据库（best-effort，未配置/失败时内部静默跳过，不 await——不阻塞响应）
  // Persist to the database (best-effort; silently skipped internally when unconfigured/failing —
  // not awaited, so it never blocks the response)
  const ti = result.txnInfo || {};
  fbTxnPersist.upsert({
    txnId       : ti.txnId,
    workspaceId,
    direction   : ti.direction,
    action      : result.action,
    amount      : ti.amount,
    currencyCode: ti.currencyCode,
    cryptoChain : ti.cryptoChain,
    fromWallet  : ti.fromWallet,
    toWallet    : ti.toWallet,
    userId      : ti.userId,
    userEmail   : ti.userEmail,
    applicantId,
    trTxnId     : result.trTxnId  || null,
    trStatus    : result.trStatus || null,
    frozen      : result.frozen   || false,
    frozenAt    : result.frozenAt || null,
    emailSent   : result.emailSent || false,
    emailTo     : result.emailTo   || null,
    complianceFlag: result.complianceFlag || false,
    env,
    source,
  });

  // 上下分：入金交易落一条待人工审核的记录（best-effort，与上面的 TR 合规流程完全独立并行，
  // 不 await——不阻塞响应）
  // Top-up/withdraw: writes a pending-review record for inbound deposits (best-effort, fully
  // independent of and parallel to the TR compliance flow above; not awaited — doesn't block the response)
  balanceOps.recordInboundDeposit(result);
}

// 记录一条「收到未配置 Workspace 的事件」告警，供前端 Workspace 面板提示运营去补配凭证。
// 未匹配到凭证时冻结/解冻会静默回退到默认凭证（大概率因 txnId 不存在于该 workspace 而失败），
// 因此这里主动告警比等冻结失败再排查更及时。
// Records a "received event for an unconfigured workspace" alert, so the frontend Workspace panel
// can prompt an operator to add the missing credentials. When no match is found, freeze/unfreeze
// silently falls back to the default credentials (which will likely fail since the txnId doesn't
// belong to that workspace) — proactively alerting here is faster than waiting to debug a failed freeze.
function checkKnownWorkspace(workspaceId, meta = {}) {
  if (!workspaceId || fbClient.isKnownWorkspace(workspaceId)) return;
  console.warn(`[FB] ⚠️ 收到未配置 Workspace 的事件: workspaceId=${workspaceId}`);
  wsAlertLog.add({ _receivedAt: new Date().toISOString(), workspaceId, ...meta });
}

// ════════════════════════════════════════════════════════
// 路由：POST /api/fireblocks/webhook（真实 Fireblocks 推送）
// Route: POST /api/fireblocks/webhook (real Fireblocks push)
// ════════════════════════════════════════════════════════
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  // 先立即返回 200，防止 Fireblocks 因超时重发
  // Return 200 immediately first, to prevent Fireblocks from retrying due to timeout
  res.json({ success: true, received: true });

  try {
    const rawBody   = req.body;
    const signature = req.headers['fireblocks-signature'];

    if (signature) {
      const rawStr = Buffer.isBuffer(rawBody) ? rawBody.toString() : JSON.stringify(rawBody);
      if (!verifyFireblocksSignature(rawStr, signature)) {
        console.warn('[FB] 签名无效，忽略本次请求');
        return;
      }
      console.log('[FB] 签名验证通过 ✅');
    } else {
      console.warn('[FB] 无签名头（测试模式）');
    }

    const { eventType, isCreate, isCompleted, data, resourceId, workspaceId } = parseWebhookPayload(rawBody);
    console.log(`[FB] 收到事件: ${eventType} | resourceId=${resourceId || '-'} | id=${data?.id || '-'} | workspaceId=${workspaceId || '-'}`);
    checkKnownWorkspace(workspaceId, { eventType, resourceId, txnId: data?.id || resourceId || null, source: 'real' });

    if (isCreate) {
      const result = await txnService.handleTransactionCreated(data, config.sumsub.defaultEnv, resourceId, workspaceId);
      recordEvent(result, config.sumsub.defaultEnv, 'real');
    } else if (isCompleted) {
      // 出金交易链上确认完成 → 把 txHash 回传更新到对应的 Sumsub Travel Rule 记录
      // Outbound transaction confirmed on-chain → write the txHash back to the corresponding Sumsub Travel Rule record
      // （分支1/2 提交时已在 tr-hash-sync-store.js 登记待同步条目，此处仅补上哈希）
      // (a pending-sync entry was already registered in tr-hash-sync-store.js when Branch 1/2 submitted; here we just fill in the hash)
      const fbTxnId = resourceId || data.id;
      const txHash  = data.txHash;
      if (!txHash) {
        console.warn(`[FB] 交易已完成但缺少 txHash (fbTxnId=${fbTxnId})，跳过哈希回传`);
      } else {
        await trHashSync.handleTransactionCompleted(fbTxnId, txHash);
      }
      // 上下分：若该交易是「出金」流程发起的（best-effort，未命中静默跳过），解除冻结 + 调用
      // Integral 扣减并标记完成
      // Top-up/withdraw: if this transaction was initiated by the "withdraw" flow (best-effort,
      // silently skipped on no match), release the hold + call Integral to debit and mark it completed
      await balanceOps.handleWithdrawCompleted(fbTxnId, txHash);
    }
  } catch (e) {
    console.error('[FB] Webhook 处理异常:', e.message, e.stack?.split('\n')[1] || '');
  }
});

// ════════════════════════════════════════════════════════
// 路由：模拟测试接口（开发调试用）
// Routes: mock test endpoints (for dev/debug use)
// ════════════════════════════════════════════════════════

// ── 模拟出金 ────────────────────────────────────────────
// Mock outbound
router.post('/test/outbound', async (req, res) => {
  try {
    const mockData = {
      id          : req.body.txnId       || `test_out_${Date.now()}`,
      operation   : 'TRANSFER',
      source      : {
        type         : 'VAULT_ACCOUNT',
        id           : req.body.userId || 'test_sender_001',
        customerRefId: req.body.email  || null,
        name         : req.body.name,
      },
      destination : { type: 'ONE_TIME_ADDRESS', id: 'test_receiver_001' },
      sourceAddress     : req.body.fromWallet  || '0xSenderWallet',
      destinationAddress: req.body.toWallet    || '0xReceiverWallet',
      amount            : req.body.amount      || '10',
      assetId           : req.body.asset       || 'ETH',
      cryptoChain       : req.body.cryptoChain || req.body.asset || 'ETH',
      customerRefId     : req.body.email       || null,
    };

    const params = new URLSearchParams({
      userId    : mockData.source.id,
      fromWallet: mockData.sourceAddress,
      toWallet  : mockData.destinationAddress,
      amount    : mockData.amount,
      currency  : mockData.assetId,
      txnId     : mockData.id,
      direction : 'out',
    });
    if (req.body.email) params.set('email', req.body.email);
    if (req.body.name)  params.set('name',  req.body.name);
    const redirectUrl = `${config.app.baseUrl}/travel-rule.html?${params.toString()}`;

    checkKnownWorkspace(req.body.workspaceId, { eventType: 'test.outbound', txnId: mockData.id, source: 'mock' });
    const result = await txnService.handleTransactionCreated(mockData, req.body.env, null, req.body.workspaceId || null);
    recordEvent(result, req.body.env || config.sumsub.defaultEnv, 'mock');

    res.json({ success: true, result: { ...result, txnInfo: undefined }, redirectUrl });
  } catch (e) {
    console.error('[FB Test Outbound]', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// ── 模拟入金 ────────────────────────────────────────────
// Mock inbound
router.post('/test/inbound', async (req, res) => {
  try {
    const mockData = {
      id          : req.body.txnId     || `test_in_${Date.now()}`,
      operation   : 'TRANSFER',
      source      : {
        type         : 'ONE_TIME_ADDRESS',
        id           : 'external_sender',
        customerRefId: req.body.email  || null,
        name         : req.body.name,
      },
      destination : {
        type: 'VAULT_ACCOUNT',
        id  : req.body.userId || 'vault_001',
      },
      sourceAddress     : req.body.fromWallet || `0xExternalSender_${Date.now().toString().slice(-8)}`,
      destinationAddress: req.body.toWallet   || '0xOurVaultAddress',
      amount            : req.body.amount     || '5.0',
      assetId           : req.body.asset      || 'ETH',
      cryptoChain       : req.body.cryptoChain || req.body.asset || 'ETH',
      customerRefId     : req.body.email      || null,
    };

    checkKnownWorkspace(req.body.workspaceId, { eventType: 'test.inbound', txnId: mockData.id, source: 'mock' });
    const result = await txnService.handleTransactionCreated(mockData, req.body.env, null, req.body.workspaceId || null);
    recordEvent(result, req.body.env || config.sumsub.defaultEnv, 'mock');

    res.json({ success: true, result: { ...result, txnInfo: undefined } });
  } catch (e) {
    console.error('[FB Test Inbound]', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// ── 重新发送邮件 ─────────────────────────────────────────
// Resend email
router.post('/resend-email', async (req, res) => {
  try {
    const { index = 0, email: overrideEmail } = req.body;
    const event = fbEventLog.at(parseInt(index));
    if (!event) return res.status(404).json({ success: false, error: `Index ${index} 无对应事件` });

    const txnInfo = event.txnInfo;
    const envName = event.env || config.sumsub.defaultEnv;
    const toEmail = overrideEmail || event.emailTo || config.mail.defaultNotifyEmail;

    if (!toEmail) {
      return res.status(400).json({ success: false, error: '未找到可用邮箱，请传入 email 参数' });
    }

    let sdkToken = null;
    if (txnInfo.direction === 'in') {
      // 入金：重新生成 WebSDK token（After Deposit 方式）
      // Inbound: regenerate the WebSDK token (After Deposit method)
      const tokenData = await trService.initInboundWebSDK(txnInfo, envName);
      sdkToken = tokenData.token;
    } else if (event.applicantId) {
      // 出金：通过 applicantId 重新生成 WebSDK token
      // Outbound: regenerate the WebSDK token via applicantId
      const tokenData = await trService.initWebSDKToken(txnInfo.userId, txnInfo, envName);
      sdkToken = tokenData.token;
    }

    await notify.sendTransactionEmail({ toEmail, toName: txnInfo.userName, sdkToken, txnInfo });

    event.emailSent  = true;
    event.emailTo    = toEmail;
    event.sdkToken   = sdkToken || event.sdkToken;

    res.json({ success: true, emailTo: toEmail, sdkRefreshed: !!sdkToken });
  } catch (e) {
    console.error('[FB] Resend email error:', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// ── 恢复冻结记录（重启后内存丢失时用） ───────────────────
// Restore freeze record (used when in-memory state is lost after a restart)
// POST /api/fireblocks/freeze/register
// body: { fbTxnId, kytTxnId?, applicantId?, frozenAt? }
router.post('/freeze/register', (req, res) => {
  const { fbTxnId, kytTxnId, applicantId, frozenAt, workspaceId } = req.body;
  if (!fbTxnId) return res.status(400).json({ success: false, error: 'fbTxnId is required' });

  const entry = {
    fbTxnId,
    direction : 'in',
    frozenAt  : frozenAt || new Date().toISOString(),
    frozen    : true,
    workspaceId: workspaceId || null,
  };
  const keys = [];
  if (kytTxnId)   { freezeStore.set(kytTxnId,            entry); keys.push(kytTxnId); }
  if (applicantId) { freezeStore.set(`app:${applicantId}`, entry); keys.push(`app:${applicantId}`); }

  console.log(`[FB] 冻结记录已恢复: fbTxnId=${fbTxnId} keys=[${keys.join(', ')}]`);
  res.json({ success: true, entry, registeredKeys: keys });
});

// ── 手工查询 / 冻结 / 解冻（按 Fireblocks 交易 ID，运营人工介入用） ──
// Manual query / freeze / unfreeze (by Fireblocks transaction ID, for ops manual intervention)
// 与「入金：After Deposit 自动冻结 → TR 批准后自动解冻」的联动逻辑（freeze-coordinator-service.js）
// 相互独立：这里直接按用户输入的 fbTxnId 调用 Fireblocks API，不依赖 freezeStore 中登记的
// trTxnId/applicantId 映射，适用于自动流程未覆盖或需要人工干预的场景（如 TR 被拒绝后人工复核放行）。
// Independent from the "inbound: After-Deposit auto-freeze → auto-unfreeze once TR is approved"
// coordination logic (freeze-coordinator-service.js): this calls the Fireblocks API directly using
// the fbTxnId the user typed in, without relying on the trTxnId/applicantId mapping registered in
// freezeStore — for cases the automatic flow doesn't cover, or that need manual intervention
// (e.g. manually releasing a transaction after its TR case was rejected).

// 手工接口未显式传入 workspaceId 时，按 fbTxnId 反查事件日志中记录的 workspaceId
// （该记录来自当初创建该交易的 webhook payload），找不到则返回 null 交给 fbClient 回退默认凭证。
// When the manual endpoints aren't given an explicit workspaceId, look it up from the event log
// entry recorded for that fbTxnId (captured from the webhook payload that originally created it);
// if not found, return null and let fbClient fall back to the default credentials.
function resolveWorkspaceId(fbTxnId, explicit) {
  if (explicit) return explicit;
  const event = fbEventLog.find((e) => e.txnInfo?.txnId === fbTxnId);
  return event?.workspaceId || null;
}

// GET /api/fireblocks/transaction/:txId — 查询交易详情（含当前状态）
// GET /api/fireblocks/transaction/:txId — query transaction details (including current status)
// 可选 query 参数 workspaceId，用于多 workspace 场景下选择正确的 API Key/私钥
// Optional workspaceId query param, used to select the right API Key/private key in multi-workspace setups
router.get('/transaction/:txId', async (req, res) => {
  try {
    const workspaceId = resolveWorkspaceId(req.params.txId, req.query.workspaceId);
    if (!fbClient.isConfigured(workspaceId)) return res.status(400).json({ success: false, error: 'Fireblocks API 未配置' });
    const data = await fbClient.getTransaction(req.params.txId, workspaceId);
    res.json({ success: true, data });
  } catch (e) {
    console.error('[FB] 查询交易失败:', e?.response?.data || e.message);
    res.status(e?.response?.status || 500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// POST /api/fireblocks/freeze — 手工冻结交易   body: { fbTxnId, workspaceId? }
// POST /api/fireblocks/freeze — manually freeze a transaction   body: { fbTxnId, workspaceId? }
// workspaceId 未传时自动按 fbTxnId 从事件日志反查；仍找不到则回退默认单 workspace 凭证。
// When workspaceId isn't passed, it's auto-resolved from the event log by fbTxnId; if still not
// found, falls back to the default single-workspace credentials.
router.post('/freeze', async (req, res) => {
  try {
    const { fbTxnId } = req.body;
    if (!fbTxnId) return res.status(400).json({ success: false, error: 'fbTxnId is required' });
    const workspaceId = resolveWorkspaceId(fbTxnId, req.body.workspaceId);
    if (!fbClient.isConfigured(workspaceId)) return res.status(400).json({ success: false, error: 'Fireblocks API 未配置' });

    const data     = await fbClient.freezeTransaction(fbTxnId, workspaceId);
    const frozenAt = new Date().toISOString();
    const event = fbEventLog.find((e) => e.txnInfo?.txnId === fbTxnId);
    if (event) Object.assign(event, { frozen: true, frozenAt, unfrozenAt: null, trRejected: false, workspaceId: event.workspaceId || workspaceId });
    await fbTxnPersist.updateFreezeState(fbTxnId, { frozen: true, frozenAt, unfrozenAt: null });

    res.json({ success: true, data, frozenAt, workspaceId });
  } catch (e) {
    console.error('[FB] 手工冻结失败:', e?.response?.data || e.message);
    res.status(e?.response?.status || 500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// POST /api/fireblocks/unfreeze — 手工解冻交易   body: { fbTxnId, workspaceId? }
// POST /api/fireblocks/unfreeze — manually unfreeze a transaction   body: { fbTxnId, workspaceId? }
router.post('/unfreeze', async (req, res) => {
  try {
    const { fbTxnId } = req.body;
    if (!fbTxnId) return res.status(400).json({ success: false, error: 'fbTxnId is required' });
    const workspaceId = resolveWorkspaceId(fbTxnId, req.body.workspaceId);
    if (!fbClient.isConfigured(workspaceId)) return res.status(400).json({ success: false, error: 'Fireblocks API 未配置' });

    const data       = await fbClient.unfreezeTransaction(fbTxnId, workspaceId);
    const unfrozenAt = new Date().toISOString();
    const event = fbEventLog.find((e) => e.txnInfo?.txnId === fbTxnId);
    if (event) Object.assign(event, { frozen: false, unfrozenAt, trRejected: false });
    await fbTxnPersist.updateFreezeState(fbTxnId, { frozen: false, unfrozenAt });

    res.json({ success: true, data, unfrozenAt, workspaceId });
  } catch (e) {
    console.error('[FB] 手工解冻失败:', e?.response?.data || e.message);
    res.status(e?.response?.status || 500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// ── 获取最近事件 ─────────────────────────────────────────
// Get recent events
router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: fbEventLog.recent(20) });
});

// ── Workspace 管理（多 workspace 凭证：Workspace ID + API Key + 私钥）───
// Workspace management (multi-workspace credentials: Workspace ID + API Key + private key)

// GET /api/fireblocks/workspaces — 列出已配置的 workspace（apiKey 已脱敏）
// GET /api/fireblocks/workspaces — list configured workspaces (apiKey masked)
router.get('/workspaces', (req, res) => {
  try {
    res.json({ success: true, data: workspaceService.list() });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// POST /api/fireblocks/workspaces — 手动添加/更新一个 workspace 的凭证
// POST /api/fireblocks/workspaces — manually add/update a workspace's credentials
// body: { id, label?, apiKey, secretKeyPem }
// secretKeyPem 为私钥文件的 PEM 文本内容（前端用 FileReader 读取 .key 文件后以字符串传入，不走 multipart 上传）
// secretKeyPem is the private key file's PEM text content (the frontend reads the .key file via
// FileReader and passes it as a string, no multipart upload involved)
router.post('/workspaces', (req, res) => {
  try {
    const { id, label, apiKey, secretKeyPem } = req.body;
    const entry = workspaceService.add({ id, label, apiKey, secretKeyPem });
    res.json({ success: true, data: entry });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// GET /api/fireblocks/workspaces/alerts — 最近收到的、workspaceId 未登记凭证的 webhook/mock 事件
// GET /api/fireblocks/workspaces/alerts — recent webhook/mock events carrying an unregistered workspaceId
router.get('/workspaces/alerts', (req, res) => {
  res.json({ success: true, data: wsAlertLog.recent(20) });
});

// ── 交易记录查询（数据库持久化，跨重启）───────────────────
// Transaction record query (database-persisted, survives restarts)

// GET /api/fireblocks/transactions — 查询持久化的 Fireblocks 交易记录（出金/入金/TR状态/冻结状态）
// GET /api/fireblocks/transactions — query persisted Fireblocks transaction records (direction/TR status/freeze state)
// query: direction? frozen?('true'|'false') env? workspaceId? q?(txnId/钱包/邮箱模糊匹配) limit? offset?
// query: direction? frozen?('true'|'false') env? workspaceId? q?(fuzzy match on txnId/wallet/email) limit? offset?
router.get('/transactions', async (req, res) => {
  if (!dbClient.isConfigured()) {
    return res.json({ success: true, configured: false, data: [] });
  }
  try {
    const { direction, frozen, env, workspaceId, q, limit, offset } = req.query;
    const data = await fbTxnPersist.list({ direction, frozen, env, workspaceId, q, limit, offset });
    res.json({ success: true, configured: true, data });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── 本方 Vault 地址缓存（钱包归属权判断依据）──────────────
// Our own Vault address cache (basis for wallet-ownership determination)

// POST /api/fireblocks/vault-addresses/sync — 枚举指定 workspace 的所有 Vault 账户+资产地址并写入缓存
// POST /api/fireblocks/vault-addresses/sync — enumerate all Vault accounts+asset addresses for the given workspace and write them to the cache
// body: { workspaceId? }（缺省用默认单 workspace 凭证）/ body: { workspaceId? } (defaults to the single-workspace credentials when omitted)
router.post('/vault-addresses/sync', async (req, res) => {
  try {
    const result = await vaultAddressService.syncAddresses(req.body.workspaceId || undefined);
    res.json(result);
  } catch (e) {
    console.error('[FB] Vault 地址同步失败:', e?.response?.data || e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// GET /api/fireblocks/vault-addresses — 列出已缓存的地址（可选 ?workspaceId= 过滤）
// GET /api/fireblocks/vault-addresses — list cached addresses (optional ?workspaceId= filter)
router.get('/vault-addresses', async (req, res) => {
  res.json({ success: true, data: await vaultAddressService.list(req.query.workspaceId || undefined) });
});

// ── 白名单地址缓存（External/Internal Wallet 地址解析依据，与上方 Vault 地址缓存互补）──────
// Whitelist address cache (basis for resolving External/Internal Wallet addresses; complements the Vault address cache above)

// POST /api/fireblocks/whitelist-addresses/sync — 枚举指定 workspace 的所有白名单钱包(External+Internal)+资产地址并写入缓存
// POST /api/fireblocks/whitelist-addresses/sync — enumerate all whitelisted wallets (External+Internal) + asset addresses for the given workspace and write them to the cache
router.post('/whitelist-addresses/sync', async (req, res) => {
  try {
    const result = await whitelistAddressService.syncAddresses(req.body.workspaceId || undefined);
    res.json(result);
  } catch (e) {
    console.error('[FB] Whitelist 地址同步失败:', e?.response?.data || e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// GET /api/fireblocks/whitelist-addresses — 列出已缓存的白名单地址（可选 ?workspaceId= 过滤）
// GET /api/fireblocks/whitelist-addresses — list cached whitelist addresses (optional ?workspaceId= filter)
router.get('/whitelist-addresses', async (req, res) => {
  res.json({ success: true, data: await whitelistAddressService.list(req.query.workspaceId || undefined) });
});

// ── 入金预检队列（对手方 VASP 主动发起的 Incoming Transfer Request）─────
// Inbound precheck queue (counterparty-VASP-initiated Incoming Transfer Request)

// GET /api/fireblocks/incoming-requests — 查询预检队列（可选 ?ownershipStatus= & ?trStatus= 过滤）
// GET /api/fireblocks/incoming-requests — query the precheck queue (optional ?ownershipStatus= & ?trStatus= filters)
router.get('/incoming-requests', async (req, res) => {
  if (!dbClient.isConfigured()) return res.json({ success: true, configured: false, data: [] });
  const { ownershipStatus, trStatus, limit } = req.query;
  res.json({ success: true, configured: true, data: await incomingReqPersist.list({ ownershipStatus, trStatus, limit }) });
});

// POST /api/fireblocks/incoming-requests/:kytTxnId/ownership — 人工确认/拒绝钱包归属权
// POST /api/fireblocks/incoming-requests/:kytTxnId/ownership — manually confirm/deny wallet ownership
// body: { confirmed: boolean, workspaceId?, env? }
router.post('/incoming-requests/:kytTxnId/ownership', async (req, res) => {
  try {
    const { confirmed, workspaceId, env } = req.body;
    await incomingTransfer.confirmOwnershipManually(
      req.params.kytTxnId, !!confirmed, env || config.sumsub.defaultEnv, workspaceId || null
    );
    res.json({ success: true });
  } catch (e) {
    console.error('[FB] 人工确认钱包归属权失败:', e?.response?.data || e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

module.exports = router;
