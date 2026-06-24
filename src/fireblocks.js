/**
 * Fireblocks Webhook 处理程序
 * 挂载到 index.js：
 *   const fireblocksRouter = require('./fireblocks');
 *   app.use('/api/fireblocks', fireblocksRouter);
 */

const express = require('express');
const crypto  = require('crypto');
const axios   = require('axios');
const { EmailClient } = require('@azure/communication-email');

const router = express.Router();

// ── 环境变量 ──────────────────────────────────────────
const SUMSUB_API_URL   = process.env.SUMSUB_API_URL  || 'https://api.sumsub.com';
const SUMSUB_APP_TOKEN = process.env.SUMSUB_APP_TOKEN;
const SUMSUB_SECRET    = process.env.SUMSUB_SECRET_KEY;
const AZURE_CONN_STR   = process.env.AZURE_COMMUNICATION_CONNECTION_STRING;
const AZURE_SENDER     = process.env.AZURE_EMAIL_SENDER;
const APP_BASE_URL     = process.env.APP_BASE_URL || 'http://localhost:3000';
const TR_LEVEL_NAME    = process.env.TR_LEVEL_NAME || 'travel-rule-sdk';

// Fireblocks Sandbox 公钥（用于验证 webhook 签名）
// 生产环境请替换为 Production 公钥
const FIREBLOCKS_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAw+fZuC+0vDYTf8fYnCN6
71iHg98lPHBmafmqZqb+TUexn9sH6qNIBZ5SgYFxFK6dYXIuJ5uoORzihREvZVZP
8DphdeKOMUrMr6b+Cchb2qS8qz8WS7xtyLU9GnBn6M5mWfjkjQr1jbilH15Zvcpz
ECC8aPUAy2EbHpnr10if2IHkIAWLYD+0khpCjpWtsfuX+LxqzlqQVW9xc6z7tshK
eCSEa6Oh8+ia7Zlu0b+2xmy2Arb6xGl+s+Rnof4lsq9tZS6f03huc+XVTmd6H2We
WxFMfGyDCX2akEg2aAvx7231/6S0vBFGiX0C+3GbXlieHDplLGoODHUt5hxbPJnK
IwIDAQAB
-----END PUBLIC KEY-----`;

// ── Sumsub 签名工具 ───────────────────────────────────
function sumsubSign(method, path, bodyStr = '') {
  const ts   = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto.createHmac('sha256', SUMSUB_SECRET);
  hmac.update(ts + method.toUpperCase() + path + bodyStr);
  return {
    'X-App-Token'      : SUMSUB_APP_TOKEN,
    'X-App-Access-Ts'  : ts,
    'X-App-Access-Sig' : hmac.digest('hex'),
    'Accept'           : 'application/json',
    'Content-Type'     : 'application/json',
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

// ── Fireblocks 签名验证 ───────────────────────────────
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

// ── Sumsub: 查找已有 TR Case ──────────────────────────
async function findExistingTRCase(walletAddress) {
  try {
    // 通过钱包地址查询已有的 KYT 交易记录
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
    const path = `/resources/applicants/-;externalUserId=${encodeURIComponent(userId)}/one`;
    const existing = await sumsubGet(path);
    console.log(`[FB] Applicant 已存在: ${existing.id}`);
    return { created: false, applicant: existing };
  } catch (e) {
    if (e?.response?.status !== 404) throw e;
  }
  // 创建新的 Applicant
  const path = `/resources/applicants?levelName=${encodeURIComponent(TR_LEVEL_NAME)}`;
  const created = await sumsubPost(path, { externalUserId: userId });
  console.log(`[FB] Applicant 创建成功: ${created.id}`);
  return { created: true, applicant: created };
}

// ── Sumsub: 创建 TR SDK Token ─────────────────────────
async function createTRSDKToken(userId, txnInfo, ttlInSecs = 3600) {
  const body = { userId, ttlInSecs, txnInfo, levelName: TR_LEVEL_NAME };
  const data = await sumsubPost('/resources/tr/sdk/init', body);
  return data;
}

// ── Azure: 发送 WebSDK 邮件 ───────────────────────────
async function sendWebSDKEmail({ toEmail, toName, sdkToken, txnInfo, direction }) {
  if (!AZURE_CONN_STR || !AZURE_SENDER) {
    console.warn('[FB] Azure 邮件配置缺失，跳过发送');
    return null;
  }

  const client   = new EmailClient(AZURE_CONN_STR);
  const sdkUrl   = `${APP_BASE_URL}/travel-rule.html?token=${sdkToken}&direction=${direction}`;
  const dirLabel = direction === 'out' ? '出金' : '入金';

  const emailMessage = {
    senderAddress: AZURE_SENDER,
    recipients: {
      to: [{ address: toEmail, displayName: toName || toEmail }],
    },
    content: {
      subject: `【Travel Rule】请完成您的 ${dirLabel} 交易信息确认`,
      plainText: `您好，\n\n请点击以下链接完成 Travel Rule 信息确认：\n${sdkUrl}\n\n交易信息：\n金额：${txnInfo.amount} ${txnInfo.currencyCode}\n此链接将在 1 小时后过期。`,
      html: `
        <html><body style="font-family:system-ui,sans-serif;color:#1a1a2e;padding:32px">
          <h2 style="color:#4f6ef7">Travel Rule 信息确认</h2>
          <p>您好，</p>
          <p>我们检测到您有一笔 <strong>${dirLabel}</strong> 交易需要完成 Travel Rule 合规确认。</p>
          <table style="border-collapse:collapse;width:100%;margin:16px 0">
            <tr style="background:#f0f2f8">
              <td style="padding:10px;border:1px solid #e5e7eb">金额</td>
              <td style="padding:10px;border:1px solid #e5e7eb"><strong>${txnInfo.amount} ${txnInfo.currencyCode}</strong></td>
            </tr>
            <tr>
              <td style="padding:10px;border:1px solid #e5e7eb">方向</td>
              <td style="padding:10px;border:1px solid #e5e7eb">${dirLabel}</td>
            </tr>
            <tr style="background:#f0f2f8">
              <td style="padding:10px;border:1px solid #e5e7eb">钱包地址</td>
              <td style="padding:10px;border:1px solid #e5e7eb;font-family:monospace;font-size:12px">
                ${direction === 'out' ? txnInfo.applicantWalletAddress : txnInfo.counterpartyWalletAddress}
              </td>
            </tr>
          </table>
          <a href="${sdkUrl}" style="display:inline-block;background:#4f6ef7;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600;margin:16px 0">
            点击完成 Travel Rule 确认 →
          </a>
          <p style="color:#6b7280;font-size:13px;margin-top:24px">此链接将在 1 小时后过期。如有疑问请联系客服。</p>
        </body></html>
      `,
    },
  };

  const poller   = await client.beginSend(emailMessage);
  const response = await poller.pollUntilDone();
  console.log(`[FB] 邮件发送成功: ${response.id} → ${toEmail}`);
  return response;
}

// ── 处理出金交易（TRANSACTION_CREATED）───────────────
async function handleOutboundTransaction(txn) {
  const {
    id: fbTxnId,
    source,
    destination,
    amount,
    assetId,
    sourceAddress,
    destinationAddress,
  } = txn;

  console.log(`[FB] 处理出金交易: ${fbTxnId}`);

  const userId    = source?.id || `fb_${fbTxnId}_out`;
  const toEmail   = source?.customerRefId || process.env.DEFAULT_NOTIFY_EMAIL;
  const walletFrom = sourceAddress || source?.walletId;
  const walletTo   = destinationAddress || destination?.walletId;

  if (!walletFrom || !walletTo) {
    console.warn('[FB] 缺少钱包地址，跳过 TR 处理');
    return;
  }

  // 1. 检查是否有已有 TR case
  const existingCase = await findExistingTRCase(walletFrom);

  if (existingCase) {
    // 有已有 case，直接提取信息提交 TR
    console.log(`[FB] 使用已有 case: ${existingCase.id}`);
    return { action: 'existing_case', caseId: existingCase.id, txnId: fbTxnId };
  }

  // 2. 没有 case，确保 Applicant 存在
  await getOrCreateApplicant(userId);

  // 3. 创建 TR SDK Token（出金方）
  const txnInfo = {
    applicantWalletAddress    : walletFrom,
    counterpartyWalletAddress : walletTo,
    amount                    : parseFloat(amount) || 0,
    currencyCode              : assetId || 'ETH',
    direction                 : 'out',
    txnId                     : fbTxnId,
  };

  const tokenData = await createTRSDKToken(userId, txnInfo);
  console.log(`[FB] TR SDK Token 创建成功: ${tokenData.token?.substring(0, 20)}...`);

  // 4. 发送邮件通知
  if (toEmail) {
    await sendWebSDKEmail({
      toEmail,
      toName    : source?.name || userId,
      sdkToken  : tokenData.token,
      txnInfo,
      direction : 'out',
    });
  }

  return { action: 'sdk_created', token: tokenData.token, txnId: fbTxnId };
}

// ── 处理入金交易（COMPLETED）─────────────────────────
async function handleInboundTransaction(txn) {
  const {
    id: fbTxnId,
    source,
    destination,
    amount,
    assetId,
    sourceAddress,
    destinationAddress,
    txHash,
  } = txn;

  console.log(`[FB] 处理入金交易: ${fbTxnId}`);

  const userId   = destination?.id || `fb_${fbTxnId}_in`;
  const toEmail  = destination?.customerRefId || process.env.DEFAULT_NOTIFY_EMAIL;
  const walletTo = destinationAddress || destination?.walletId;

  if (!walletTo) {
    console.warn('[FB] 缺少接收方钱包地址，跳过 TR 处理');
    return;
  }

  // 1. 检查是否有出金方创建的 TR case（通过 txHash 或 txnId 查询）
  const existingCase = await findExistingTRCase(walletTo);

  if (existingCase) {
    console.log(`[FB] 找到出金方 TR case: ${existingCase.id}，直接作为 beneficiary 提交`);
    // 使用出金方的 txnId 作为 beneficiaryTxnId
    const txnInfo = { beneficiaryTxnId: existingCase.id };
    const tokenData = await createTRSDKToken(userId, txnInfo);

    if (toEmail) {
      await sendWebSDKEmail({
        toEmail,
        toName    : destination?.name || userId,
        sdkToken  : tokenData.token,
        txnInfo   : { amount, currencyCode: assetId, counterpartyWalletAddress: walletTo },
        direction : 'in',
      });
    }
    return { action: 'beneficiary_sdk_created', token: tokenData.token, txnId: fbTxnId };
  }

  // 2. 没有找到已有 case，创建新的入金 TR case
  await getOrCreateApplicant(userId);

  const txnInfo = {
    applicantWalletAddress    : walletTo,
    counterpartyWalletAddress : sourceAddress || source?.walletId || 'unknown',
    amount                    : parseFloat(amount) || 0,
    currencyCode              : assetId || 'ETH',
    direction                 : 'in',
    txnId                     : fbTxnId,
  };

  const tokenData = await createTRSDKToken(userId, txnInfo);

  if (toEmail) {
    await sendWebSDKEmail({
      toEmail,
      toName    : destination?.name || userId,
      sdkToken  : tokenData.token,
      txnInfo,
      direction : 'in',
    });
  }

  return { action: 'inbound_sdk_created', token: tokenData.token, txnId: fbTxnId };
}

// ════════════════════════════════════════════════════════
// Webhook 主路由：POST /api/fireblocks/webhook
// ════════════════════════════════════════════════════════
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  // 立即返回 200，避免 Fireblocks 重试
  res.json({ success: true, received: true });

  try {
    const rawBody  = req.body;
    const signature = req.headers['fireblocks-signature'];

    // 验证签名（测试时可注释掉）
    if (signature) {
      const isValid = verifyFireblocksSignature(rawBody.toString(), signature);
      if (!isValid) {
        console.warn('[FB] 签名验证失败，忽略此 webhook');
        return;
      }
      console.log('[FB] 签名验证通过 ✅');
    } else {
      console.warn('[FB] 未收到签名头，跳过验证（测试模式）');
    }

    const payload = JSON.parse(rawBody.toString());
    const { type, data } = payload;

    console.log(`[FB] 收到事件: ${type}`, data?.id || '');

    // 根据事件类型分发处理
    switch (type) {
      case 'TRANSACTION_CREATED':
        // 新建交易 → 出金流程
        if (data?.operation === 'TRANSFER') {
          await handleOutboundTransaction(data);
        }
        break;

      case 'TRANSACTION_STATUS_UPDATED':
        // 交易状态更新 → 入金确认
        if (data?.status === 'COMPLETED' && data?.direction === 'INCOMING') {
          await handleInboundTransaction(data);
        }
        break;

      default:
        console.log(`[FB] 忽略事件类型: ${type}`);
    }
  } catch (e) {
    console.error('[FB] Webhook 处理异常:', e.message);
  }
});

// ════════════════════════════════════════════════════════
// 测试接口：手动触发处理（开发调试用）
// POST /api/fireblocks/test/outbound
// POST /api/fireblocks/test/inbound
// ════════════════════════════════════════════════════════
router.post('/test/outbound', async (req, res) => {
  try {
    const mockTxn = {
      id                  : req.body.txnId || `test_out_${Date.now()}`,
      source              : { id: req.body.userId || 'test_sender_001', customerRefId: req.body.email },
      destination         : { id: 'test_receiver_001' },
      sourceAddress       : req.body.fromWallet || '0xSenderWalletAddress',
      destinationAddress  : req.body.toWallet   || '0xReceiverWalletAddress',
      amount              : req.body.amount      || '10',
      assetId             : req.body.asset       || 'ETH',
      operation           : 'TRANSFER',
    };
    const result = await handleOutboundTransaction(mockTxn);
    res.json({ success: true, result });
  } catch (e) {
    console.error('[FB Test]', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

router.post('/test/inbound', async (req, res) => {
  try {
    const mockTxn = {
      id                  : req.body.txnId || `test_in_${Date.now()}`,
      source              : { id: 'test_sender_001' },
      destination         : { id: req.body.userId || 'test_receiver_001', customerRefId: req.body.email },
      sourceAddress       : req.body.fromWallet || '0xSenderWalletAddress',
      destinationAddress  : req.body.toWallet   || '0xReceiverWalletAddress',
      amount              : req.body.amount      || '10',
      assetId             : req.body.asset       || 'ETH',
      status              : 'COMPLETED',
      direction           : 'INCOMING',
    };
    const result = await handleInboundTransaction(mockTxn);
    res.json({ success: true, result });
  } catch (e) {
    console.error('[FB Test]', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

module.exports = router;
