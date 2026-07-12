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
const { verifyFireblocksSignature, parseWebhookPayload } = require('../webhooks/fireblocks-signature');

const router = express.Router();

// 把 handleTransactionCreated 的结果落一条事件到 fbEventLog（真实 Webhook / 模拟测试共用）
// Record the result of handleTransactionCreated as an event in fbEventLog (shared by real webhook / mock test)
function recordEvent(result, env, source) {
  if (result.action === 'skipped') return;
  fbEventLog.add({
    _receivedAt      : new Date().toISOString(),
    txnInfo          : result.txnInfo,
    action           : result.action,
    applicantId      : result.applicantId || result.sumsubApplicantId || null,
    trTxnId          : result.trTxnId     || null,
    trStatus         : result.trStatus    || null,
    frozen           : result.frozen      || false,
    frozenAt         : result.frozenAt    || null,
    sdkToken         : result.sdkToken    || null,
    emailSent        : result.emailSent   || false,
    emailTo          : result.emailTo     || null,
    env,
    source,
  });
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

    const { eventType, isCreate, isCompleted, data, resourceId } = parseWebhookPayload(rawBody);
    console.log(`[FB] 收到事件: ${eventType} | resourceId=${resourceId || '-'} | id=${data?.id || '-'}`);

    if (isCreate) {
      const result = await txnService.handleTransactionCreated(data, config.sumsub.defaultEnv, resourceId);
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

    const result = await txnService.handleTransactionCreated(mockData, req.body.env);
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

    const result = await txnService.handleTransactionCreated(mockData, req.body.env);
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
  const { fbTxnId, kytTxnId, applicantId, frozenAt } = req.body;
  if (!fbTxnId) return res.status(400).json({ success: false, error: 'fbTxnId is required' });

  const entry = {
    fbTxnId,
    direction : 'in',
    frozenAt  : frozenAt || new Date().toISOString(),
    frozen    : true,
  };
  const keys = [];
  if (kytTxnId)   { freezeStore.set(kytTxnId,            entry); keys.push(kytTxnId); }
  if (applicantId) { freezeStore.set(`app:${applicantId}`, entry); keys.push(`app:${applicantId}`); }

  console.log(`[FB] 冻结记录已恢复: fbTxnId=${fbTxnId} keys=[${keys.join(', ')}]`);
  res.json({ success: true, entry, registeredKeys: keys });
});

// ── 获取最近事件 ─────────────────────────────────────────
// Get recent events
router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: fbEventLog.recent(20) });
});

module.exports = router;
