/**
 * Fireblocks Webhook 处理程序
 * 路由前缀：/api/fireblocks
 * 挂载方式（index.js）：
 *   const fireblocksRouter = require('./fireblocks');
 *   app.use('/api/fireblocks', fireblocksRouter);
 */

const express    = require('express');
const crypto     = require('crypto');
const axios      = require('axios');
const nodemailer = require('nodemailer');

const router = express.Router();

// ── 环境变量 ──────────────────────────────────────────
const SUMSUB_API_URL = process.env.SUMSUB_API_URL  || 'https://api.sumsub.com';
const SUMSUB_TOKEN   = process.env.SUMSUB_APP_TOKEN;
const SUMSUB_SECRET  = process.env.SUMSUB_SECRET_KEY;
const APP_BASE_URL   = process.env.APP_BASE_URL     || 'http://localhost:3000';
const TR_LEVEL_NAME  = process.env.TR_LEVEL_NAME    || 'travel-rule-sdk';

// Fireblocks Sandbox 公钥（生产环境替换为 Production 公钥）
const FIREBLOCKS_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAw+fZuC+0vDYTf8fYnCN6
71iHg98lPHBmafmqZqb+TUexn9sH6qNIBZ5SgYFxFK6dYXIuJ5uoORzihREvZVZP
8DphdeKOMUrMr6b+Cchb2qS8qz8WS7xtyLU9GnBn6M5mWfjkjQr1jbilH15Zvcpz
ECC8aPUAy2EbHpnr10if2IHkIAWLYD+0khpCjpWtsfuX+LxqzlqQVW9xc6z7tshK
eCSEa6Oh8+ia7Zlu0b+2xmy2Arb6xGl+s+Rnof4lsq9tZS6f03huc+XVTmd6H2We
WxFMfGyDCX2akEg2aAvx7231/6S0vBFGiX0C+3GbXlieHDplLGoODHUt5hxbPJnK
IwIDAQAB
-----END PUBLIC KEY-----`;

// ════════════════════════════════════════════════════════
// 邮件服务（nodemailer + Mailtrap）
// 生产环境只需修改此处的 transporter 配置
// ════════════════════════════════════════════════════════
let _transporter;

function getMailTransporter() {
  if (!_transporter) {
    _transporter = nodemailer.createTransport({
      host : process.env.MAILTRAP_HOST || 'sandbox.smtp.mailtrap.io',
      port : parseInt(process.env.MAILTRAP_PORT) || 2525,
      auth : {
        user: process.env.MAILTRAP_USER,
        pass: process.env.MAILTRAP_PASS,
      },
    });
  }
  return _transporter;
}

// ── 邮件模版 ──────────────────────────────────────────
function buildEmailTemplate({ direction, toName, sdkUrl, amount, currencyCode, fromWallet, toWallet, txnId }) {
  const isOut    = direction === 'out';
  const dirLabel = isOut ? '出金' : '入金';
  const color    = isOut ? '#f59e0b' : '#10b981';
  const headerBg = isOut
    ? 'linear-gradient(135deg,#1a1a2e,#16213e)'
    : 'linear-gradient(135deg,#10b981,#059669)';
  const btnColor = isOut ? '#4f6ef7' : '#10b981';

  const subject = `【Travel Rule】请完成${dirLabel}交易信息确认`;

  const html = `
<!DOCTYPE html>
<html lang="zh">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">

  <!-- Header -->
  <tr><td style="background:${headerBg};padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">⛓️ Travel Rule ${dirLabel}确认</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">请在链接过期前完成信息确认</p>
  </td></tr>

  <!-- Body -->
  <tr><td style="padding:32px">
    <p style="color:#374151;font-size:15px;margin:0 0 12px">您好${toName ? `，${toName}` : ''}，</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      我们检测到您有一笔 <strong>${dirLabel}</strong> 交易，根据 Travel Rule 合规要求，
      需要您完成交易双方信息确认。
    </p>

    <!-- 交易信息表格 -->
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

    <!-- CTA 按钮 -->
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
      此链接将在 <strong>1 小时</strong>后过期 · 如有疑问请联系客服
    </p>
  </td></tr>

  <!-- Footer -->
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">
      此邮件由系统自动发送，请勿直接回复
    </p>
  </td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    `您好${toName ? `，${toName}` : ''}，`,
    ``,
    `请点击以下链接完成 Travel Rule ${dirLabel}信息确认：`,
    sdkUrl,
    ``,
    `交易信息：`,
    `金额：${amount} ${currencyCode}`,
    `方向：${dirLabel}`,
    `发送钱包：${fromWallet || '-'}`,
    `接收钱包：${toWallet || '-'}`,
    txnId ? `交易 ID：${txnId}` : '',
    ``,
    `此链接将在 1 小时后过期。`,
  ].filter(Boolean).join('\n');

  return { subject, html, text };
}

// ── 发送邮件 ──────────────────────────────────────────
async function sendEmail({ toEmail, toName, direction, sdkToken, txnInfo }) {
  if (!process.env.MAILTRAP_USER || !process.env.MAILTRAP_PASS) {
    console.warn('[FB Email] Mailtrap 未配置，跳过发送');
    return null;
  }

  const sdkUrl = `${APP_BASE_URL}/travel-rule.html?token=${encodeURIComponent(sdkToken)}&direction=${direction}`;

  const { subject, html, text } = buildEmailTemplate({
    direction,
    toName,
    sdkUrl,
    amount      : txnInfo.amount,
    currencyCode: txnInfo.currencyCode || txnInfo.assetId,
    fromWallet  : txnInfo.applicantWalletAddress,
    toWallet    : txnInfo.counterpartyWalletAddress,
    txnId       : txnInfo.txnId,
  });

  const transport = getMailTransporter();
  const info = await transport.sendMail({
    from   : `"${process.env.EMAIL_FROM_NAME || 'Travel Rule System'}" <${process.env.EMAIL_FROM_ADDRESS || 'noreply@example.com'}>`,
    to     : toName ? `"${toName}" <${toEmail}>` : toEmail,
    subject,
    html,
    text,
  });

  console.log(`[FB Email] 发送成功 → ${toEmail} | messageId: ${info.messageId}`);
  return info;
}

// ════════════════════════════════════════════════════════
// Sumsub 工具函数
// ════════════════════════════════════════════════════════
function sumsubSign(method, path, bodyStr = '') {
  const ts   = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto.createHmac('sha256', SUMSUB_SECRET);
  hmac.update(ts + method.toUpperCase() + path + bodyStr);
  return {
    'X-App-Token'     : SUMSUB_TOKEN,
    'X-App-Access-Ts' : ts,
    'X-App-Access-Sig': hmac.digest('hex'),
    'Accept'          : 'application/json',
    'Content-Type'    : 'application/json',
  };
}

async function sumsubGet(path) {
  const r = await axios.get(SUMSUB_API_URL + path, { headers: sumsubSign('GET', path) });
  return r.data;
}

async function sumsubPost(path, body = {}) {
  const bodyStr = JSON.stringify(body);
  const r = await axios.post(SUMSUB_API_URL + path, bodyStr, { headers: sumsubSign('POST', path, bodyStr) });
  return r.data;
}

// ── Sumsub: 查找已有 TR Case ──────────────────────────
async function findExistingTRCase(walletAddress) {
  try {
    const path = `/resources/kyt/txns?applicantWalletAddress=${encodeURIComponent(walletAddress)}&limit=5`;
    const data = await sumsubGet(path);
    const txns = data?.list || data?.items || [];
    if (txns.length > 0) {
      console.log(`[FB] 找到已有 TR case: ${txns[0].id}`);
      return txns[0];
    }
    return null;
  } catch (e) {
    console.log(`[FB] 未找到已有 TR case: ${e.message}`);
    return null;
  }
}

// ── Sumsub: 查找或创建 Applicant ─────────────────────
async function getOrCreateApplicant(userId) {
  try {
    const existing = await sumsubGet(
      `/resources/applicants/-;externalUserId=${encodeURIComponent(userId)}/one`
    );
    console.log(`[FB] Applicant 已存在: ${existing.id}`);
    return { created: false, applicant: existing };
  } catch (e) {
    if (e?.response?.status !== 404) throw e;
  }
  const created = await sumsubPost(
    `/resources/applicants?levelName=${encodeURIComponent(TR_LEVEL_NAME)}`,
    { externalUserId: userId }
  );
  console.log(`[FB] Applicant 创建成功: ${created.id}`);
  return { created: true, applicant: created };
}

// ── Sumsub: 创建 TR SDK Token ─────────────────────────
async function createTRSDKToken(userId, txnInfo, ttlInSecs = 3600) {
  return sumsubPost('/resources/tr/sdk/init', {
    userId, ttlInSecs, txnInfo, levelName: TR_LEVEL_NAME,
  });
}

// ════════════════════════════════════════════════════════
// 业务处理：出金
// ════════════════════════════════════════════════════════
async function handleOutboundTransaction(txn) {
  const { id: fbTxnId, source, destination, amount, assetId,
          sourceAddress, destinationAddress, cryptoChain } = txn;

  console.log(`[FB] 处理出金交易: ${fbTxnId}`);

  const userId     = source?.id       || `fb_${fbTxnId}_out`;
  const toEmail    = source?.customerRefId || process.env.DEFAULT_NOTIFY_EMAIL;
  const walletFrom = sourceAddress    || source?.walletId;
  const walletTo   = destinationAddress || destination?.walletId;

  if (!walletFrom || !walletTo) {
    console.warn('[FB] 缺少钱包地址，跳过处理');
    return { action: 'skipped', reason: 'missing_wallet' };
  }

  // 1. 检查已有 TR case
  const existingCase = await findExistingTRCase(walletFrom);
  if (existingCase) {
    console.log(`[FB] 使用已有 case: ${existingCase.id}`);
    return { action: 'existing_case', caseId: existingCase.id, txnId: fbTxnId };
  }

  // 2. 确保 Applicant 存在
  await getOrCreateApplicant(userId);

  // 3. 构造 txnInfo
  const txnInfo = {
    applicantWalletAddress    : walletFrom,
    counterpartyWalletAddress : walletTo,
    amount                    : parseFloat(amount) || 0,
    currencyCode              : assetId      || 'ETH',
    cryptoChain               : cryptoChain  || assetId || 'ETH',
    direction                 : 'out',
    txnId                     : fbTxnId,
  };

  // 4. 创建 TR SDK Token
  const tokenData = await createTRSDKToken(userId, txnInfo);
  console.log(`[FB] TR Token 创建成功`);

  // 5. 发送邮件
  if (toEmail) {
    await sendEmail({
      toEmail,
      toName   : source?.name || userId,
      direction: 'out',
      sdkToken : tokenData.token,
      txnInfo,
    });
  }

  return { action: 'sdk_created', txnId: fbTxnId, emailSent: !!toEmail };
}

// ════════════════════════════════════════════════════════
// 业务处理：入金
// ════════════════════════════════════════════════════════
async function handleInboundTransaction(txn) {
  const { id: fbTxnId, source, destination, amount, assetId,
          sourceAddress, destinationAddress } = txn;

  console.log(`[FB] 处理入金交易: ${fbTxnId}`);

  const userId   = destination?.id  || `fb_${fbTxnId}_in`;
  const toEmail  = destination?.customerRefId || process.env.DEFAULT_NOTIFY_EMAIL;
  const walletTo = destinationAddress || destination?.walletId;

  if (!walletTo) {
    console.warn('[FB] 缺少接收方钱包地址，跳过处理');
    return { action: 'skipped', reason: 'missing_wallet' };
  }

  // 1. 查找出金方已有 TR case（作为 beneficiaryTxnId）
  const existingCase = await findExistingTRCase(walletTo);

  let txnInfo;
  if (existingCase) {
    console.log(`[FB] 找到出金方 TR case，作为 beneficiary 提交`);
    txnInfo = { beneficiaryTxnId: existingCase.id };
  } else {
    console.log(`[FB] 未找到出金方 case，创建新入金 TR case`);
    await getOrCreateApplicant(userId);
    txnInfo = {
      applicantWalletAddress    : walletTo,
      counterpartyWalletAddress : sourceAddress || source?.walletId || 'unknown',
      amount                    : parseFloat(amount) || 0,
      currencyCode              : assetId || 'ETH',
      cryptoChain               : txn.cryptoChain || assetId || 'ETH',
      direction                 : 'in',
      txnId                     : fbTxnId,
    };
  }

  // 2. 创建 TR SDK Token
  const tokenData = await createTRSDKToken(userId, txnInfo);
  console.log(`[FB] TR Token 创建成功`);

  // 3. 发送邮件
  if (toEmail) {
    await sendEmail({
      toEmail,
      toName   : destination?.name || userId,
      direction: 'in',
      sdkToken : tokenData.token,
      txnInfo  : {
        ...txnInfo,
        amount,
        currencyCode              : assetId,
        applicantWalletAddress    : walletTo,
        counterpartyWalletAddress : sourceAddress || source?.walletId,
      },
    });
  }

  return { action: existingCase ? 'beneficiary_sdk_created' : 'inbound_sdk_created',
           txnId: fbTxnId, emailSent: !!toEmail };
}

// ════════════════════════════════════════════════════════
// Fireblocks 签名验证
// ════════════════════════════════════════════════════════
function verifyFireblocksSignature(rawBody, signature) {
  try {
    const verifier = crypto.createVerify('RSA-SHA512');
    verifier.write(rawBody);
    verifier.end();
    return verifier.verify(FIREBLOCKS_PUBLIC_KEY, signature, 'base64');
  } catch (e) {
    console.error('[FB] 签名验证异常:', e.message);
    return false;
  }
}

// ════════════════════════════════════════════════════════
// 路由：POST /api/fireblocks/webhook
// ════════════════════════════════════════════════════════
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  // 立即返回 200，防止 Fireblocks 重试
  res.json({ success: true, received: true });

  try {
    const rawBody   = req.body;
    const signature = req.headers['fireblocks-signature'];

    if (signature) {
      if (!verifyFireblocksSignature(rawBody.toString(), signature)) {
        console.warn('[FB] 签名验证失败，忽略');
        return;
      }
      console.log('[FB] 签名验证通过 ✅');
    } else {
      console.warn('[FB] 无签名头（测试模式）');
    }

    const { type, data } = JSON.parse(rawBody.toString());
    console.log(`[FB] 事件: ${type} | id: ${data?.id || '-'}`);

    switch (type) {
      case 'TRANSACTION_CREATED':
        if (data?.operation === 'TRANSFER') await handleOutboundTransaction(data);
        break;
      case 'TRANSACTION_STATUS_UPDATED':
        if (data?.status === 'COMPLETED' && data?.direction === 'INCOMING')
          await handleInboundTransaction(data);
        break;
      default:
        console.log(`[FB] 忽略事件: ${type}`);
    }
  } catch (e) {
    console.error('[FB] Webhook 异常:', e.message);
  }
});

// ════════════════════════════════════════════════════════
// 路由：测试接口（开发调试用）
// ════════════════════════════════════════════════════════
router.post('/test/outbound', async (req, res) => {
  try {
    const result = await handleOutboundTransaction({
      id                : req.body.txnId       || `test_out_${Date.now()}`,
      source            : { id: req.body.userId || 'test_sender_001',
                            customerRefId: req.body.email,
                            name: req.body.name },
      destination       : { id: 'test_receiver_001' },
      sourceAddress     : req.body.fromWallet  || '0xSenderWallet',
      destinationAddress: req.body.toWallet    || '0xReceiverWallet',
      amount            : req.body.amount      || '10',
      assetId           : req.body.asset       || 'ETH',
      cryptoChain       : req.body.cryptoChain || req.body.asset || 'ETH',
      operation         : 'TRANSFER',
    });
    res.json({ success: true, result });
  } catch (e) {
    console.error('[FB Test Out]', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

router.post('/test/inbound', async (req, res) => {
  try {
    const result = await handleInboundTransaction({
      id                : req.body.txnId       || `test_in_${Date.now()}`,
      source            : { id: 'test_sender_001' },
      destination       : { id: req.body.userId || 'test_receiver_001',
                            customerRefId: req.body.email,
                            name: req.body.name },
      sourceAddress     : req.body.fromWallet  || '0xSenderWallet',
      destinationAddress: req.body.toWallet    || '0xReceiverWallet',
      amount            : req.body.amount      || '10',
      assetId           : req.body.asset       || 'ETH',
      cryptoChain       : req.body.cryptoChain || req.body.asset || 'ETH',
      status            : 'COMPLETED',
      direction         : 'INCOMING',
    });
    res.json({ success: true, result });
  } catch (e) {
    console.error('[FB Test In]', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

module.exports = router;
