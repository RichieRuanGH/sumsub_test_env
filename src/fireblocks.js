/**
 * Fireblocks Webhook 处理程序
 * 路由前缀：/api/fireblocks（挂载于 index.js）
 *
 * 只处理 TRANSACTION_CREATED 事件：
 *   分支1 — 钱包地址已有 TR case → 取 applicant 信息直接提交 Travel Rule
 *   分支2 — 无已有 case → 创建 applicant → 生成 WebSDK Token → 发邮件
 *
 * 所有配置从 config.js 读取，业务逻辑从 tr.js 的 service 层调用。
 */

const express    = require('express');
const crypto     = require('crypto');
const nodemailer = require('nodemailer');
const config     = require('./config');
const trService  = require('./tr').service;

const router = express.Router();

// 最近 20 条 TRANSACTION_CREATED 事件（供前端页面展示）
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

  return `<!DOCTYPE html>
<html lang="zh">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background:${headerBg};padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">⛓️ Travel Rule ${dirLabel}确认</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">请在链接过期前完成信息确认</p>
  </td></tr>
  <tr><td style="padding:32px">
    <p style="color:#374151;font-size:15px;margin:0 0 12px">您好${toName ? `，${toName}` : ''}，</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      我们检测到您有一笔 <strong>${dirLabel}</strong> 交易，根据 Travel Rule 合规要求，需要您完成信息确认。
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
      ${txnId ? `
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">交易 ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb">${txnId}</td>
      </tr>` : ''}
    </table>
    <table width="100%" cellpadding="0" cellspacing="0">
      <tr><td align="center" style="padding-bottom:24px">
        <a href="${sdkUrl}"
          style="display:inline-block;background:${btnColor};color:#fff;padding:14px 36px;
                 border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">
          点击完成 Travel Rule 确认 →
        </a>
      </td></tr>
    </table>
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      此链接将在 <strong>${Math.round(config.sumsub.sdkTtlSecs / 3600)} 小时</strong>后过期 · 如有疑问请联系客服
    </p>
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

  const isOut    = txnInfo.direction === 'out';
  const dirLabel = isOut ? '出金' : '入金';
  const sdkUrl   = `${config.app.baseUrl}/travel-rule.html`
                 + `?token=${encodeURIComponent(sdkToken)}&direction=${txnInfo.direction}`;

  const html = buildEmailHtml({
    dirLabel,
    isOut,
    sdkUrl,
    toName,
    amount      : txnInfo.amount,
    currencyCode: txnInfo.currencyCode,
    fromWallet  : txnInfo.fromWallet,
    toWallet    : txnInfo.toWallet,
    txnId       : txnInfo.txnId,
  });

  const text = [
    `您好${toName ? `，${toName}` : ''}，`,
    '',
    `请点击以下链接完成 Travel Rule ${dirLabel}信息确认：`,
    sdkUrl,
    '',
    `金额：${txnInfo.amount} ${txnInfo.currencyCode}  |  方向：${dirLabel}`,
    `发送钱包：${txnInfo.fromWallet || '-'}`,
    `接收钱包：${txnInfo.toWallet || '-'}`,
    txnInfo.txnId ? `交易 ID：${txnInfo.txnId}` : '',
  ].filter(Boolean).join('\n');

  const info = await getMailer().sendMail({
    from   : `"${config.mail.fromName}" <${config.mail.fromAddress}>`,
    to     : toName ? `"${toName}" <${toEmail}>` : toEmail,
    subject: `【Travel Rule】请完成${dirLabel}交易信息确认`,
    html,
    text,
  });

  console.log(`[FB] 邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
  return info;
}

// ════════════════════════════════════════════════════════
// 从 Fireblocks webhook payload 提取标准化交易信息
// ════════════════════════════════════════════════════════
function extractTxnInfo(data) {
  return {
    txnId       : data.id,
    fromWallet  : data.sourceAddress      || data.source?.walletId,
    toWallet    : data.destinationAddress || data.destination?.walletId,
    amount      : parseFloat(data.amount) || 0,
    currencyCode: data.assetId            || 'ETH',
    cryptoChain : data.cryptoChain        || data.assetId || 'ETH',
    direction   : 'out',
    userId      : data.source?.id         || `fb_${data.id}`,
    userEmail   : data.source?.customerRefId || config.mail.defaultNotifyEmail,
    userName    : data.source?.name,
  };
}

// ════════════════════════════════════════════════════════
// 核心业务：处理 TRANSACTION_CREATED
// ════════════════════════════════════════════════════════
async function handleTransactionCreated(data) {
  if (data.operation !== 'TRANSFER') {
    console.log(`[FB] 非 TRANSFER 操作 (${data.operation})，跳过`);
    return { action: 'skipped', reason: 'non_transfer' };
  }

  const txnInfo = extractTxnInfo(data);
  console.log(`[FB] TRANSACTION_CREATED | txnId=${txnInfo.txnId} | from=${txnInfo.fromWallet} | to=${txnInfo.toWallet}`);

  if (!txnInfo.fromWallet || !txnInfo.toWallet) {
    console.warn('[FB] 缺少钱包地址，跳过');
    return { action: 'skipped', reason: 'missing_wallets' };
  }

  // ── 分支1：已有 TR case ──────────────────────────────
  const existing = await trService.findExistingCase(txnInfo.fromWallet);
  if (existing.found) {
    console.log(`[FB] 分支1：已有 case (txnId=${existing.txnId})，直接提交 TR`);
    const applicant = await trService.getApplicant(existing.applicantId);
    const result    = await trService.submitTravelRuleDirect(existing.applicantId, txnInfo);
    console.log(`[FB] 分支1 完成：applicantId=${applicant.id}`);
    return { action: 'direct_submit', applicantId: applicant.id, existingTxnId: existing.txnId, result };
  }

  // ── 分支2：无已有 case ───────────────────────────────
  console.log(`[FB] 分支2：无已有 case，创建 applicant 并生成 WebSDK`);
  const { applicant } = await trService.getOrCreateApplicant(txnInfo.userId);
  const tokenData     = await trService.initWebSDKToken(txnInfo.userId, txnInfo);

  if (txnInfo.userEmail) {
    await sendTREmail({
      toEmail : txnInfo.userEmail,
      toName  : txnInfo.userName,
      sdkToken: tokenData.token,
      txnInfo,
    });
  } else {
    console.warn('[FB] 分支2：无目标邮箱，跳过发送');
  }

  console.log(`[FB] 分支2 完成：applicantId=${applicant.id}, emailSent=${!!txnInfo.userEmail}`);
  return { action: 'websdk_created', applicantId: applicant.id, emailSent: !!txnInfo.userEmail };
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
// 路由：POST /api/fireblocks/webhook
// ════════════════════════════════════════════════════════
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  // 立即返回 200，防止 Fireblocks 超时重试
  res.json({ success: true, received: true });

  try {
    const rawBody   = req.body;
    const signature = req.headers['fireblocks-signature'];

    if (signature) {
      if (!verifyFireblocksSignature(rawBody.toString(), signature)) {
        console.warn('[FB] 签名无效，忽略本次请求');
        return;
      }
      console.log('[FB] 签名验证通过 ✅');
    } else {
      console.warn('[FB] 无签名头（测试模式）');
    }

    const { type, data } = JSON.parse(rawBody.toString());
    console.log(`[FB] 收到事件: ${type} | id=${data?.id || '-'}`);

    if (type === 'TRANSACTION_CREATED') {
      const result = await handleTransactionCreated(data);
      if (result.action !== 'skipped') {
        fbWebhookStore.unshift({
          _receivedAt : new Date().toISOString(),
          txnInfo     : extractTxnInfo(data),
          action      : result.action,
          applicantId : result.applicantId,
        });
        if (fbWebhookStore.length > 20) fbWebhookStore.pop();
      }
    }
    // 其他事件类型（状态更新等）不做处理
  } catch (e) {
    console.error('[FB] Webhook 处理异常:', e.message);
  }
});

// ════════════════════════════════════════════════════════
// 路由：测试接口（开发调试）
// ════════════════════════════════════════════════════════
router.post('/test/outbound', async (req, res) => {
  try {
    const mockData = {
      id                : req.body.txnId       || `test_out_${Date.now()}`,
      operation         : 'TRANSFER',
      source            : {
        id           : req.body.userId || 'test_sender_001',
        customerRefId: req.body.email,
        name         : req.body.name,
      },
      destination       : { id: 'test_receiver_001' },
      sourceAddress     : req.body.fromWallet  || '0xSenderWallet',
      destinationAddress: req.body.toWallet    || '0xReceiverWallet',
      amount            : req.body.amount      || '10',
      assetId           : req.body.asset       || 'ETH',
      cryptoChain       : req.body.cryptoChain || req.body.asset || 'ETH',
    };

    // 目标1：构建 travel-rule.html 预填 URL，方便直接跳转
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

    const result = await handleTransactionCreated(mockData);

    if (result.action !== 'skipped') {
      fbWebhookStore.unshift({
        _receivedAt : new Date().toISOString(),
        txnInfo     : extractTxnInfo(mockData),
        action      : result.action,
        applicantId : result.applicantId,
      });
      if (fbWebhookStore.length > 20) fbWebhookStore.pop();
    }

    res.json({ success: true, result, redirectUrl });
  } catch (e) {
    console.error('[FB Test]', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// GET /api/fireblocks/webhook/recent — 供前端轮询展示最近事件
router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: fbWebhookStore.slice(0, 20) });
});

module.exports = router;
