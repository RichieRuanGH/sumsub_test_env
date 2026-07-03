'use strict';
/**
 * Fireblocks Webhook 处理程序
 * 路由前缀：/api/fireblocks（挂载于 index.js）
 *
 * 支持 Fireblocks Webhook 事件格式：
 *   新格式: { eventType: "transaction.created", resourceId: "...", data: {...} }
 *   旧格式: { type: "TRANSACTION_CREATED", data: {...} }
 *
 * 钱包地址解析优先级：
 *   1. data.sourceAddress / data.destinationAddress（直接提供）
 *   2. 若为空，调用 Fireblocks API GET /v1/vault/accounts/{id}/{assetId}/addresses 查询
 *
 * TR txnId 使用 resourceId（若存在），否则使用 data.id
 */

const express     = require('express');
const crypto      = require('crypto');
const nodemailer  = require('nodemailer');
const config      = require('./config');
const trService   = require('./tr').service;
const fbClient    = require('./fireblocks-client');
const freezeStore = require('./txn-freeze-store');

const router = express.Router();

// 最近 20 条事件（真实 + 模拟）
const fbWebhookStore = [];

// ════════════════════════════════════════════════════════
// 邮件服务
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

function buildEmailHtml({ dirLabel, isOut, sdkUrl, amount, currencyCode, fromWallet, toWallet, txnId, toName }) {
  const color    = isOut ? '#f59e0b' : '#10b981';
  const headerBg = isOut
    ? 'linear-gradient(135deg,#1a1a2e,#16213e)'
    : 'linear-gradient(135deg,#10b981,#059669)';
  const btnColor = isOut ? '#4f6ef7' : '#10b981';

  const actionSection = sdkUrl
    ? `<table width="100%" cellpadding="0" cellspacing="0">
        <tr><td align="center" style="padding-bottom:24px">
          <a href="${sdkUrl}"
            style="display:inline-block;background:${btnColor};color:#fff;padding:14px 36px;
                   border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">
            点击完成 Travel Rule 确认 →
          </a>
        </td></tr>
      </table>`
    : `<p style="text-align:center;color:#6b7280;font-size:13px;padding:12px 0;border:1px dashed #e5e7eb;border-radius:8px">
        此邮件为入金交易通知，如需完成 Travel Rule 确认，请联系客服或等待进一步指示。
      </p>`;

  return `<!DOCTYPE html>
<html lang="zh">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background:${headerBg};padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">⛓️ Travel Rule ${dirLabel}${sdkUrl ? '确认' : '通知'}</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">${sdkUrl ? '请在链接过期前完成信息确认' : '系统自动发送的交易通知'}</p>
  </td></tr>
  <tr><td style="padding:32px">
    <p style="color:#374151;font-size:15px;margin:0 0 12px">您好${toName ? `，${toName}` : ''}，</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      我们检测到您有一笔 <strong>${dirLabel}</strong> 交易，根据 Travel Rule 合规要求，${sdkUrl ? '需要您完成信息确认。' : '系统已记录此交易信息。'}
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"
      style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;margin-bottom:24px">
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%">交易金额</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e;font-weight:700">${amount} ${currencyCode}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">方向</td>
        <td style="padding:10px 16px;font-size:14px;color:${color};font-weight:600;border-top:1px solid #e5e7eb">
          ${isOut ? '🔼' : '🔽'} ${dirLabel}
        </td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">发送钱包</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${fromWallet || '-'}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">接收钱包</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${toWallet || '-'}</td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">交易 ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb">${txnId || '-'}</td>
      </tr>
    </table>
    ${actionSection}
    ${sdkUrl ? `<p style="color:#9ca3af;font-size:12px;text-align:center;margin:8px 0 0">
      此链接将在 <strong>${Math.round(config.sumsub.sdkTtlSecs / 3600)} 小时</strong>后过期 · 如有疑问请联系客服
    </p>` : ''}
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">此邮件由系统自动发送，请勿直接回复</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

async function sendTREmail({ toEmail, toName, sdkToken, txnInfo }) {
  if (!config.mail.user || !config.mail.pass) {
    console.warn('[FB] 邮件未配置，跳过发送');
    return null;
  }

  const isOut    = txnInfo.direction !== 'in';
  const dirLabel = isOut ? '出金' : '入金';
  const sdkUrl   = sdkToken
    ? `${config.app.baseUrl}/travel-rule.html?token=${encodeURIComponent(sdkToken)}&direction=${isOut ? 'out' : 'in'}`
    : null;

  const html = buildEmailHtml({
    dirLabel, isOut, sdkUrl, toName,
    amount      : txnInfo.amount,
    currencyCode: txnInfo.currencyCode,
    fromWallet  : txnInfo.fromWallet,
    toWallet    : txnInfo.toWallet,
    txnId       : txnInfo.txnId,
  });

  const text = [
    `您好${toName ? `，${toName}` : ''}，`,
    '',
    sdkUrl
      ? `请点击以下链接完成 Travel Rule ${dirLabel}信息确认：\n${sdkUrl}`
      : `我们检测到您有一笔${dirLabel}交易，系统已记录此交易信息。`,
    '',
    `金额：${txnInfo.amount} ${txnInfo.currencyCode}  |  方向：${dirLabel}`,
    `发送钱包：${txnInfo.fromWallet || '-'}`,
    `接收钱包：${txnInfo.toWallet   || '-'}`,
    txnInfo.txnId ? `交易 ID：${txnInfo.txnId}` : '',
  ].filter(Boolean).join('\n');

  const info = await getMailer().sendMail({
    from   : `"${config.mail.fromName}" <${config.mail.fromAddress}>`,
    to     : toName ? `"${toName}" <${toEmail}>` : toEmail,
    subject: `【Travel Rule】${dirLabel}交易${sdkUrl ? '确认' : '通知'}`,
    html,
    text,
  });

  console.log(`[FB] 邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
  return info;
}

// ════════════════════════════════════════════════════════
// 从 Fireblocks webhook data 对象提取标准化交易信息
//
// resourceId 优先作为 txnId（新 Fireblocks webhook 格式顶层字段）
// 钱包地址解析优先级：
//   1. data.sourceAddress / data.destinationAddress
//   2. 若空且 Fireblocks API 已配置 → 调用 GET /v1/vault/accounts/{id}/{assetId}/addresses
// ════════════════════════════════════════════════════════
async function extractTxnInfo(data, resourceId = null) {
  const txnId    = resourceId || data.id;
  const srcType  = data.source?.type || '';
  const dstType  = data.destination?.type || '';
  const isVaultSrc  = ['VAULT_ACCOUNT', 'INTERNAL_WALLET'].includes(srcType);
  const isVaultDest = ['VAULT_ACCOUNT', 'INTERNAL_WALLET'].includes(dstType);
  // 外部 → 我方 vault = 入金；我方 vault → 外部 = 出金
  const direction   = (!isVaultSrc && isVaultDest) ? 'in' : 'out';

  // ── 钱包地址解析 ─────────────────────────────────────
  let fromWallet = (data.sourceAddress      || '').trim();
  let toWallet   = (data.destinationAddress || '').trim();

  if (fbClient.isConfigured()) {
    // 发送方地址为空时，查询 Fireblocks vault 地址
    if (!fromWallet && data.source?.id && data.assetId) {
      try {
        fromWallet = await fbClient.getVaultAddress(data.source.id, data.assetId) || '';
        if (fromWallet) console.log(`[FB] 发送方钱包查询成功: vault=${data.source.id} → ${fromWallet}`);
      } catch (e) {
        console.warn(`[FB] 发送方钱包查询失败 (vault=${data.source.id} asset=${data.assetId}):`, e.message);
      }
    }

    // 接收方地址为空时，查询 Fireblocks vault 地址
    if (!toWallet && data.destination?.id && data.assetId) {
      try {
        toWallet = await fbClient.getVaultAddress(data.destination.id, data.assetId) || '';
        if (toWallet) console.log(`[FB] 接收方钱包查询成功: vault=${data.destination.id} → ${toWallet}`);
      } catch (e) {
        console.warn(`[FB] 接收方钱包查询失败 (vault=${data.destination.id} asset=${data.assetId}):`, e.message);
      }
    }
  } else if (!fromWallet || !toWallet) {
    console.warn('[FB] FIREBLOCKS_API_KEY 未配置，无法查询 vault 钱包地址');
  }

  // 最终回退：使用 walletId（部分事件类型会提供）
  if (!fromWallet) fromWallet = data.source?.walletId || null;
  if (!toWallet)   toWallet   = data.destination?.walletId || null;

  // customerRefId 若含 @ 则视为邮箱，否则使用默认通知邮箱
  const refId     = data.customerRefId || data.source?.customerRefId || '';
  const userEmail = (refId && refId.includes('@')) ? refId : (config.mail.defaultNotifyEmail || null);

  return {
    txnId,
    fromWallet  : fromWallet  || null,
    toWallet    : toWallet    || null,
    amount      : parseFloat(data.amount) || 0,
    currencyCode: data.assetId            || 'ETH',
    cryptoChain : data.cryptoChain        || data.assetId || 'ETH',
    direction,
    userId      : refId || data.source?.id || `fb_${txnId}`,
    userEmail,
    userName    : data.source?.name || data.destination?.name,
  };
}

// ════════════════════════════════════════════════════════
// 核心业务：处理 TRANSACTION_CREATED / transaction.created
// 返回值含 txnInfo，供调用方存入 fbWebhookStore
// ════════════════════════════════════════════════════════
async function handleTransactionCreated(data, envName, resourceId = null) {
  const operation = data.operation || data.type || '';
  if (operation && operation !== 'TRANSFER') {
    console.log(`[FB] 非 TRANSFER 操作 (${operation})，跳过`);
    return { action: 'skipped', reason: 'non_transfer', txnInfo: null };
  }

  const txnInfo = await extractTxnInfo(data, resourceId);
  console.log(`[FB] TRANSACTION | txnId=${txnInfo.txnId} | dir=${txnInfo.direction} | amount=${txnInfo.amount} | from=${txnInfo.fromWallet || '?'} | to=${txnInfo.toWallet || '?'} | env=${envName || 'default'}`);

  // 金额精确为 0.014 时触发入金 TR + 冻结测试流程（无论原方向）
  if (Math.abs(txnInfo.amount - 0.014) < 1e-9 && txnInfo.direction !== 'in') {
    console.log('[FB] 检测到测试金额 0.014，强制触发入金 TR + 冻结流程（钱包地址对调）');
    const tmp        = txnInfo.fromWallet;
    txnInfo.fromWallet = txnInfo.toWallet;
    txnInfo.toWallet   = tmp;
    txnInfo.direction  = 'in';
  }

  // ── 入金：After Deposit TR + 冻结 + 通知邮件 ─────────
  if (txnInfo.direction === 'in') {
    let trTxnId          = null;
    let trStatus         = null;
    let sdkToken         = null;
    let sumsubApplicantId = null;

    // 步骤1：查重，避免对同一笔入金重复创建 TR 交换
    const existingIn = await trService.findInboundTxn(txnInfo.txnId, txnInfo.toWallet, envName);
    if (existingIn.found) {
      console.log(`[FB] 入金：已有 TR case (id=${existingIn.txnId})，跳过创建`);
      trTxnId  = existingIn.txnId;
      trStatus = 'existing';
    } else if (txnInfo.fromWallet && txnInfo.toWallet) {
      // 步骤2a：优先尝试直接 API（POST /resources/kyt/txns），需 Dashboard 启用规则包
      try {
        const trResult    = await trService.createInboundTravelRule(txnInfo, envName);
        trTxnId           = trResult.id || trResult.txnId || null;
        trStatus          = trResult.status || 'created';
        sumsubApplicantId = trResult.applicantId || null;
        console.log(`[FB] 入金：TR 已提交 (id=${trTxnId}, status=${trStatus})`);
      } catch (e) {
        if (e?.response?.status === 404) {
          // 步骤2b：降级为 WebSDK 方式（不需要 Dashboard 规则包）
          console.log('[FB] 入金：直接 API 不可用(404)，降级为 WebSDK 方式');
          try {
            const { applicant } = await trService.getOrCreateApplicant(txnInfo.userId, { env: envName });
            sumsubApplicantId   = applicant.id;
            const tokenData     = await trService.initInboundWebSDK(txnInfo, envName);
            sdkToken  = tokenData.token;
            trStatus  = 'sdk_created';
            console.log(`[FB] 入金：WebSDK token 已生成 (After Deposit 降级方案)`);
          } catch (sdkErr) {
            console.error('[FB] 入金：WebSDK 生成失败:', sdkErr?.response?.data || sdkErr.message);
            trStatus = 'error';
          }
        } else {
          console.error('[FB] 入金：TR 提交失败:', e?.response?.data || e.message);
          trStatus = 'error';
        }
      }
    } else {
      console.warn('[FB] 入金：钱包地址不完整，跳过 TR 提交');
      trStatus = 'skipped_no_wallets';
    }

    // 步骤3：冻结 Fireblocks 入金交易（等待 TR 完成后解冻）
    // 仅当 TR 成功创建（非已有/非跳过/非失败）时才冻结
    let frozen   = false;
    let frozenAt = null;
    const needsFreeze = trStatus === 'created' || trStatus === 'sdk_created';
    if (needsFreeze && fbClient.isConfigured()) {
      try {
        await fbClient.freezeTransaction(txnInfo.txnId);
        frozen   = true;
        frozenAt = new Date().toISOString();
        // 存储映射：Sumsub TR ID / applicantId → Fireblocks txnId，供 TR 完成时解冻
        const entry = { fbTxnId: txnInfo.txnId, direction: 'in', frozenAt, frozen: true };
        if (trTxnId)           freezeStore.set(trTxnId,              entry);
        if (sumsubApplicantId) freezeStore.set(`app:${sumsubApplicantId}`, entry);
        console.log(`[FB] 入金：交易已冻结 fbTxnId=${txnInfo.txnId}`);
      } catch (e) {
        console.warn('[FB] 入金：冻结失败（交易可能已结算或不支持冻结）:', e?.response?.data || e.message);
      }
    }

    // 步骤4：发送邮件（有 SDK token 则附链接，否则发纯通知）
    let emailSent = false;
    if (txnInfo.userEmail) {
      await sendTREmail({ toEmail: txnInfo.userEmail, toName: txnInfo.userName, sdkToken, txnInfo });
      emailSent = true;
    } else {
      console.warn('[FB] 入金：无目标邮箱，跳过发送');
    }
    return { action: 'inbound_tr', trTxnId, trStatus, frozen, frozenAt, emailSent, emailTo: txnInfo.userEmail || null, sdkToken: sdkToken || null, sumsubApplicantId: sumsubApplicantId || null, txnInfo };
  }

  // ── 出金：钱包地址校验 ────────────────────────────────
  if (!txnInfo.fromWallet || !txnInfo.toWallet) {
    console.warn('[FB] 出金缺少钱包地址，跳过 TR 流程');
    return { action: 'skipped', reason: 'missing_wallets', txnInfo };
  }

  // ── 分支1：已有 TR case ──────────────────────────────
  const existing = await trService.findExistingCase(txnInfo.fromWallet, envName);
  if (existing.found) {
    console.log(`[FB] 分支1：已有 case (txnId=${existing.txnId})，直接提交 TR`);
    const applicant = await trService.getApplicant(existing.applicantId, envName);
    const result    = await trService.submitTravelRuleDirect(existing.applicantId, txnInfo, envName);
    console.log(`[FB] 分支1 完成：applicantId=${applicant.id}`);
    return { action: 'direct_submit', applicantId: applicant.id, existingTxnId: existing.txnId, result, emailSent: false, txnInfo };
  }

  // ── 分支2：无已有 case ───────────────────────────────
  console.log(`[FB] 分支2：无已有 case，创建 applicant 并生成 WebSDK`);
  const { applicant } = await trService.getOrCreateApplicant(txnInfo.userId, { env: envName });
  const tokenData     = await trService.initWebSDKToken(txnInfo.userId, txnInfo, envName);

  let emailSent = false;
  if (txnInfo.userEmail) {
    await sendTREmail({ toEmail: txnInfo.userEmail, toName: txnInfo.userName, sdkToken: tokenData.token, txnInfo });
    emailSent = true;
  } else {
    console.warn('[FB] 分支2：无目标邮箱，跳过发送');
  }

  console.log(`[FB] 分支2 完成：applicantId=${applicant.id}, emailSent=${emailSent}`);
  return { action: 'websdk_created', applicantId: applicant.id, emailSent, emailTo: txnInfo.userEmail || null, txnInfo };
}

// ════════════════════════════════════════════════════════
// Fireblocks Webhook 签名验证（RSA-SHA512）
// ════════════════════════════════════════════════════════
function verifyFireblocksSignature(rawBodyStr, signature) {
  try {
    const verifier = crypto.createVerify('RSA-SHA512');
    verifier.write(rawBodyStr);
    verifier.end();
    return verifier.verify(config.fireblocks.publicKey, signature, 'base64');
  } catch (e) {
    console.error('[FB] 签名验证异常:', e.message);
    return false;
  }
}

// ════════════════════════════════════════════════════════
// 公共工具：解析 webhook payload，提取事件类型 + data + resourceId
// ════════════════════════════════════════════════════════
function parseWebhookPayload(rawBody) {
  let payload;
  if (Buffer.isBuffer(rawBody))             payload = JSON.parse(rawBody.toString());
  else if (typeof rawBody === 'string')     payload = JSON.parse(rawBody);
  else if (rawBody && typeof rawBody === 'object') payload = rawBody;
  else throw new Error('Empty or unreadable webhook body');

  // 支持新格式（eventType）和旧格式（type）
  const eventType = payload.eventType || payload.type || '';
  const isCreate  = eventType === 'transaction.created'
                 || eventType === 'TRANSACTION_CREATED';
  const data       = payload.data || {};
  const resourceId = payload.resourceId || null;

  return { payload, eventType, isCreate, data, resourceId };
}

// ════════════════════════════════════════════════════════
// 路由：POST /api/fireblocks/webhook（真实 Fireblocks 推送）
// ════════════════════════════════════════════════════════
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  // 先立即返回 200，防止 Fireblocks 因超时重发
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

    const { eventType, isCreate, data, resourceId } = parseWebhookPayload(rawBody);
    console.log(`[FB] 收到事件: ${eventType} | resourceId=${resourceId || '-'} | id=${data?.id || '-'}`);

    if (isCreate) {
      const result = await handleTransactionCreated(data, config.sumsub.defaultEnv, resourceId);
      if (result.action !== 'skipped') {
        fbWebhookStore.unshift({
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
          env              : config.sumsub.defaultEnv,
          source           : 'real',
        });
        if (fbWebhookStore.length > 20) fbWebhookStore.pop();
      }
    }
  } catch (e) {
    console.error('[FB] Webhook 处理异常:', e.message, e.stack?.split('\n')[1] || '');
  }
});

// ════════════════════════════════════════════════════════
// 路由：模拟测试接口（开发调试用）
// ════════════════════════════════════════════════════════

// ── 模拟出金 ────────────────────────────────────────────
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

    const result = await handleTransactionCreated(mockData, req.body.env);

    if (result.action !== 'skipped') {
      fbWebhookStore.unshift({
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
        env              : req.body.env || config.sumsub.defaultEnv,
        source           : 'mock',
      });
      if (fbWebhookStore.length > 20) fbWebhookStore.pop();
    }

    res.json({ success: true, result: { ...result, txnInfo: undefined }, redirectUrl });
  } catch (e) {
    console.error('[FB Test Outbound]', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// ── 模拟入金 ────────────────────────────────────────────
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

    const result = await handleTransactionCreated(mockData, req.body.env);

    if (result.action !== 'skipped') {
      fbWebhookStore.unshift({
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
        env              : req.body.env || config.sumsub.defaultEnv,
        source           : 'mock',
      });
      if (fbWebhookStore.length > 20) fbWebhookStore.pop();
    }

    res.json({ success: true, result: { ...result, txnInfo: undefined } });
  } catch (e) {
    console.error('[FB Test Inbound]', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// ── 重新发送邮件 ─────────────────────────────────────────
router.post('/resend-email', async (req, res) => {
  try {
    const { index = 0, email: overrideEmail } = req.body;
    const event = fbWebhookStore[parseInt(index)];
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
      const tokenData = await trService.initInboundWebSDK(txnInfo, envName);
      sdkToken = tokenData.token;
    } else if (event.applicantId) {
      // 出金：通过 applicantId 重新生成 WebSDK token
      const tokenData = await trService.initWebSDKToken(txnInfo.userId, txnInfo, envName);
      sdkToken = tokenData.token;
    }

    await sendTREmail({ toEmail, toName: txnInfo.userName, sdkToken, txnInfo });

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
router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: fbWebhookStore.slice(0, 20) });
});

module.exports = router;
// 导出事件存储供 tr.js 在 TR 完成时回写解冻状态
module.exports.fbWebhookStore = fbWebhookStore;
