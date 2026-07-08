/**
 * Travel Rule 模块
 *
 * 导出两部分：
 *   module.exports.router，挂载到 /api/tr
 *   module.exports.service → 供 fireblocks.js 调用的业务函数集合
 */
const express     = require('express');
const crypto      = require('crypto');
const axios       = require('axios');
const nodemailer  = require('nodemailer');
const config      = require('./config');
const freezeStore = require('./txn-freeze-store');
const fbClient    = require('./fireblocks-client');

const router = express.Router();

const { trLevelName, sdkTtlSecs, environments, defaultEnv, levelNames, kycLevelIndividual, kycLevelCompany } = config.sumsub;

// encodeURIComponent 不转义 ( ) ! * '，但 Sumsub 侧签名校验会将其按百分号编码规范化，
// 导致我们计算 HMAC 用的 path 与服务端重建的 path 不一致（signature mismatch）。
// 这里对查询参数值做更严格的编码，确保与服务端归一化结果一致。
function strictEncode(str) {
  return encodeURIComponent(str).replace(/[()!*']/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

// ════════════════════════════════════════════════════════
// Sumsub HTTP 客户端（支持按请求切换 sandbox / production）
// ════════════════════════════════════════════════════════

// envName 不传或无效时回退到 config.sumsub.defaultEnv
function resolveEnv(envName) {
  const key       = environments[envName] ? envName : defaultEnv;
  const envConfig = environments[key];
  if (!envConfig?.appToken || !envConfig?.secretKey) {
    throw new Error(`Sumsub 环境 "${key}" 未配置 appToken/secretKey，请检查 .env`);
  }
  return { key, ...envConfig };
}

function sign(envConfig, method, path, bodyStr = '') {
  const ts   = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto.createHmac('sha256', envConfig.secretKey);
  hmac.update(ts + method.toUpperCase() + path + bodyStr);
  return {
    'X-App-Token'      : envConfig.appToken,
    'X-App-Access-Ts'  : ts,
    'X-App-Access-Sig' : hmac.digest('hex'),
    'Accept'           : 'application/json',
    'Content-Type'     : 'application/json',
  };
}

async function sumsubGet(path, envName) {
  const envConfig = resolveEnv(envName);
  const res = await axios.get(envConfig.apiUrl + path, { headers: sign(envConfig, 'GET', path) });
  return res.data;
}

async function sumsubPost(path, body = {}, envName) {
  const envConfig = resolveEnv(envName);
  const bodyStr = JSON.stringify(body);
  const res = await axios.post(envConfig.apiUrl + path, bodyStr, { headers: sign(envConfig, 'POST', path, bodyStr) });
  return res.data;
}

async function sumsubDelete(path, envName) {
  const envConfig = resolveEnv(envName);
  const res = await axios.delete(envConfig.apiUrl + path, { headers: sign(envConfig, 'DELETE', path) });
  return res.data;
}

async function sumsubPatch(path, body = {}, envName) {
  const envConfig = resolveEnv(envName);
  const bodyStr = JSON.stringify(body);
  const res = await axios.patch(envConfig.apiUrl + path, bodyStr, { headers: sign(envConfig, 'PATCH', path, bodyStr) });
  return res.data;
}

// ════════════════════════════════════════════════════════
// 邮件发送（WebSDK 链接通知）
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

function buildSDKEmailHtml({ toName, sdkUrl, amount, currencyCode, direction, fromWallet, toWallet, txnId }) {
  const isOut    = direction !== 'in';
  const dirLabel = isOut ? '出金' : '入金';
  const dirColor = isOut ? '#f59e0b' : '#10b981';
  const headerBg = isOut
    ? 'linear-gradient(135deg,#1a1a2e,#16213e)'
    : 'linear-gradient(135deg,#10b981,#059669)';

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
        <td style="padding:10px 16px;font-size:14px;color:${dirColor};font-weight:600;border-top:1px solid #e5e7eb">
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
    <table width="100%" cellpadding="0" cellspacing="0">
      <tr><td align="center" style="padding-bottom:24px">
        <a href="${sdkUrl}"
          style="display:inline-block;background:#4f6ef7;color:#fff;padding:14px 36px;
                 border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">
          点击完成 Travel Rule 确认 →
        </a>
      </td></tr>
    </table>
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      此链接将在 <strong>${Math.round(sdkTtlSecs / 3600)} 小时</strong>后过期 · 如有疑问请联系客服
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

async function sendSDKEmail({ toEmail, toName, sdkToken, amount, currencyCode, direction = 'out', fromWallet, toWallet, txnId }) {
  if (!config.mail.user || !config.mail.pass) {
    console.warn('[TR] 邮件未配置，跳过发送');
    return null;
  }
  const dirLabel = direction === 'in' ? '入金' : '出金';
  const sdkUrl   = `${config.app.baseUrl}/travel-rule.html`
                 + `?token=${encodeURIComponent(sdkToken)}&direction=${direction}`;
  const greeting = toName ? `您好，${toName}，` : '您好，';

  const html = buildSDKEmailHtml({ toName, sdkUrl, amount, currencyCode, direction, fromWallet, toWallet, txnId });
  const text = [
    greeting,
    '',
    `请点击以下链接完成 Travel Rule ${dirLabel}信息确认：`,
    sdkUrl,
    '',
    `交易金额：${amount} ${currencyCode}`,
    `方向：${dirLabel}`,
    `发送钱包：${fromWallet || '-'}`,
    `接收钱包：${toWallet   || '-'}`,
    `交易 ID：${txnId       || '-'}`,
    '',
    `链接将在 ${Math.round(sdkTtlSecs / 3600)} 小时后过期。`,
  ].join('\n');

  const info = await getMailer().sendMail({
    from   : `"${config.mail.fromName}" <${config.mail.fromAddress}>`,
    to     : toName ? `"${toName}" <${toEmail}>` : toEmail,
    subject: '【Travel Rule】请完成出金交易信息确认',
    html,
    text,
  });
  console.log(`[TR] 邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
  return { messageId: info.messageId, sdkUrl };
}

// ════════════════════════════════════════════════════════
// 业务服务函数（导出供 fireblocks.js 使用）
// ════════════════════════════════════════════════════════

/**
 * 根据钱包地址查找已有 TR case。
 * 返回 { found: bool, txnId?, applicantId?, rawTxn? }
 */
async function findExistingCase(walletAddress, envName) {
  try {
    const data = await sumsubGet(
      `/resources/kyt/txns/list?applicantWalletAddress=${encodeURIComponent(walletAddress)}&limit=5`,
      envName
    );
    const txns = data?.list || data?.items || data?.data || [];
    if (txns.length > 0) {
      const txn = txns[0];
      console.log(`[TR] 找到已有 case: txnId=${txn.id}, applicantId=${txn.applicantId}`);
      return { found: true, txnId: txn.id, applicantId: txn.applicantId, rawTxn: txn };
    }
    return { found: false };
  } catch (e) {
    const status = e?.response?.status;
    console.warn(`[TR] findExistingCase 查询失败 (HTTP ${status || 'N/A'}):`, e.message);
    return { found: false };
  }
}

/**
 * 通过 applicantId 获取 applicant 详情。
 */
async function getApplicant(applicantId, envName) {
  return sumsubGet(`/resources/applicants/${applicantId}/one`, envName);
}

/**
 * 通过 externalUserId 查找 applicant，不存在返回 null。
 */
async function findApplicant(externalUserId, envName) {
  try {
    return await sumsubGet(
      `/resources/applicants/-;externalUserId=${encodeURIComponent(externalUserId)}/one`,
      envName
    );
  } catch (e) {
    if (e?.response?.status === 404) return null;
    throw e;
  }
}

/**
 * 查找或创建 applicant。
 * 返回 { created: bool, applicant }
 *
 * 检查逻辑：先按 externalUserId（即传入的 userId）查找是否已有 applicant，
 * 若存在则直接复用；若不存在，则按客户类型创建，KYC/KYB level 默认：
 *   individual → config.sumsub.kycLevelIndividual
 *   company    → config.sumsub.kycLevelCompany
 * （与 Travel Rule SDK 使用的 trLevelName 是两个不同的 level，互不影响）
 *
 * options.type:      'individual'（默认）| 'company'
 * options.info:       applicant 基础信息
 *   Individual: { firstName, lastName, country }
 *   Company:    { companyName, registrationNumber, country }
 * options.levelName: 显式覆盖创建时使用的 level（不传则按 type 自动选择 KYC/KYB level）
 * options.env:        'sandbox' | 'production'（默认 config.sumsub.defaultEnv）
 */
async function getOrCreateApplicant(externalUserId, options = {}) {
  const { type = 'individual', info = {}, levelName, env } = options;

  const existing = await findApplicant(externalUserId, env);
  if (existing) {
    console.log(`[TR] Applicant 已存在: ${existing.id} (userId=${externalUserId})，跳过创建`);
    return { created: false, applicant: existing };
  }

  const defaultKycLevel = type === 'company' ? kycLevelCompany : kycLevelIndividual;
  const resolvedLevel   = levelName || defaultKycLevel;

  const body = { externalUserId };
  if (type !== 'individual') body.type = type;
  if (Object.keys(info).length > 0) body.info = info;

  const created = await sumsubPost(
    `/resources/applicants?levelName=${strictEncode(resolvedLevel)}`,
    body,
    env
  );
  console.log(`[TR] Applicant 创建成功: ${created.id} (type=${type}, level=${resolvedLevel})`);
  return { created: true, applicant: created };
}

/**
 * 分支1：直接通过 API 提交 Travel Rule（applicant 已有验证数据）。
 * 调用 POST /resources/kyt/txns 以 applicantId + 交易信息直接创建 KYT/TR 记录。
 *
 * txnInfo 字段：fromWallet, toWallet, amount, currencyCode, cryptoChain, direction, txnId
 * txnInfo.vasp（可选，机构间传输）：
 *   { originatorVasp: { vaspName, vaspLei, vaspBic, vaspCountry },
 *     beneficiaryVasp: { vaspName, vaspLei, vaspBic, vaspCountry } }
 */
async function submitTravelRuleDirect(applicantId, txnInfo, envName) {
  const body = {
    applicantId,
    info: {
      applicantWalletAddress    : txnInfo.fromWallet,
      counterpartyWalletAddress : txnInfo.toWallet,
      amount                    : txnInfo.amount,
      currencyCode              : txnInfo.currencyCode,
      direction                 : txnInfo.direction,
      txnId                     : txnInfo.txnId,
      ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
      ...(txnInfo.vasp        ? txnInfo.vasp                         : {}),
    },
  };
  return sumsubPost('/resources/kyt/txns', body, envName);
}

/**
 * 查询是否已有匹配的入金 Travel Rule 记录（避免重复创建）。
 * 优先按 paymentTxnId 精确查找，同时匹配受益人钱包地址。
 * 返回 { found: bool, txnId?, rawTxn? }
 */
async function findInboundTxn(paymentTxnId, beneficiaryWallet, envName) {
  try {
    const parts = ['data.type=travelRule', 'data.info.direction=in'];
    if (paymentTxnId)     parts.push(`data.info.paymentTxnId=${encodeURIComponent(paymentTxnId)}`);
    if (beneficiaryWallet) parts.push(`data.applicant.paymentMethod.accountId=${encodeURIComponent(beneficiaryWallet)}`);
    const data = await sumsubGet(`/resources/kyt/txns/query/-;${parts.join(';')}`, envName);
    // query 端点返回 { list: { items: [...], totalItems: N } }
    const txns = data?.list?.items || data?.list || data?.items || data?.data || (Array.isArray(data) ? data : []);
    if (txns.length > 0) {
      const txn = txns[0];
      console.log(`[TR] 入金：找到已有 TR case: txnId=${txn.id}`);
      return { found: true, txnId: txn.id, rawTxn: txn };
    }
    return { found: false };
  } catch (e) {
    const status = e?.response?.status;
    if (status !== 404) console.warn(`[TR] findInboundTxn 查询失败 (HTTP ${status || 'N/A'}):`, e.message);
    return { found: false };
  }
}

/**
 * 创建入金方向的 Travel Rule 交易（"After Deposit" 直接 API 方式）。
 * 作为受益人 VASP，在收到链上入金但缺少 TR 数据交换时主动发起事后核查。
 * 需要在 Sumsub Dashboard → Rules Library 中安装并激活 Travel Rule 规则包。
 *
 * txnInfo 字段：
 *   txnId        — 用作 paymentTxnId（Fireblocks TX ID 或链上 Hash）
 *   toWallet     — 受益人（我方）钱包地址
 *   fromWallet   — 发送方（外部）钱包地址
 *   userId       — 受益人在我系统中的 externalUserId
 *   userName     — 受益人姓名（可选）
 *   amount, currencyCode, cryptoChain
 */
async function createInboundTravelRule(txnInfo, envName) {
  const applicant = {
    externalUserId: txnInfo.userId,
    paymentMethod : { type: 'crypto', accountId: txnInfo.toWallet },
  };
  if (txnInfo.userName) applicant.fullName = txnInfo.userName;

  const body = {
    type       : 'travelRule',
    info       : {
      direction    : 'in',
      paymentTxnId : txnInfo.txnId,
      amount       : txnInfo.amount,
      currencyCode : txnInfo.currencyCode,
      ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
    },
    applicant,
    counterparty: {
      paymentMethod: { type: 'crypto', accountId: txnInfo.fromWallet },
    },
  };

  const result = await sumsubPost('/resources/kyt/txns', body, envName);
  console.log(`[TR] 入金 TR 创建成功: id=${result.id || result.txnId}, status=${result.status}`);
  return result;
}

/**
 * 入金 WebSDK Token（"After Deposit" WebSDK 降级方案）。
 * 当 POST /resources/kyt/txns 不可用时（Dashboard 未配置规则包），
 * 改为生成 WebSDK Token 供受益人通过链接完成入金 TR 确认。
 * Sumsub 后续会基于 paymentTxnId 联系发送方 VASP。
 */
async function initInboundWebSDK(txnInfo, envName) {
  const body = {
    userId   : txnInfo.userId,
    ttlInSecs: txnInfo.ttlInSecs || sdkTtlSecs,
    levelName: txnInfo.levelName || trLevelName,
    txnInfo  : {
      direction                : 'in',
      paymentTxnId             : txnInfo.txnId,
      applicantWalletAddress   : txnInfo.toWallet,
      counterpartyWalletAddress: txnInfo.fromWallet,
      amount                   : txnInfo.amount,
      currencyCode             : txnInfo.currencyCode,
      ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
    },
  };
  const result = await sumsubPost('/resources/tr/sdk/init', body, envName);
  console.log(`[TR] 入金 WebSDK token 生成成功 (After Deposit 降级方案)`);
  return result;
}

/**
 * 分支2：生成 TR WebSDK Token，用于用户在前端页面完成 Travel Rule 确认。
 *
 * txnInfo 字段：fromWallet, toWallet, amount, currencyCode, cryptoChain, direction, txnId
 * txnInfo.vasp（可选，机构间传输）：
 *   { originatorVasp: { vaspName, vaspLei, vaspBic, vaspCountry },
 *     beneficiaryVasp: { vaspName, vaspLei, vaspBic, vaspCountry } }
 */
async function initWebSDKToken(externalUserId, txnInfo, envName) {
  const body = {
    userId    : externalUserId,
    ttlInSecs : txnInfo.ttlInSecs || sdkTtlSecs,
    levelName : txnInfo.levelName || trLevelName,
    txnInfo   : {
      applicantWalletAddress    : txnInfo.fromWallet,
      counterpartyWalletAddress : txnInfo.toWallet,
      amount                    : txnInfo.amount,
      currencyCode              : txnInfo.currencyCode,
      direction                 : txnInfo.direction,
      txnId                     : txnInfo.txnId,
      ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
      ...(txnInfo.vasp        ? txnInfo.vasp                         : {}),
    },
  };
  return sumsubPost('/resources/tr/sdk/init', body, envName);
}

// ════════════════════════════════════════════════════════
// Express 路由（测试 / 调试用）
// ════════════════════════════════════════════════════════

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
// body: { method, path, body, env }
// 后端负责签名，前端只传业务参数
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
router.post('/init/out', wrap(async req => {
  const {
    userId, levelName, ttlInSecs,
    txnId, applicantWalletAddress, counterpartyWalletAddress,
    amount, currencyCode, cryptoChain,
    email, name,
    // applicant 类型与信息
    applicantType, applicantInfo,
    // 若前端已在 Step 0 完成 Applicant 检查/创建，传入其 id，强制复用同一条记录，
    // 不再按 userId 重新查找/创建，避免与 Step 0 使用的 applicant 产生分叉
    applicantId,
    // VASP 信息（机构间传输）: { originatorVasp: {...}, beneficiaryVasp: {...} }
    vasp,
    // 运行环境：'sandbox' | 'production'
    env,
  } = req.body;

  if (!userId)                    throw new Error('userId is required');
  if (!applicantWalletAddress)    throw new Error('applicantWalletAddress is required');
  if (!counterpartyWalletAddress) throw new Error('counterpartyWalletAddress is required');
  if (!amount)                    throw new Error('amount is required');
  if (!currencyCode)              throw new Error('currencyCode is required');

  // 步骤1+2：检查/创建 applicant（KYC/KYB level 按客户类型自动选择，与下方 TR SDK level 无关）
  // 若显式传入 applicantId（Step 0 已确认），直接复用该记录，不再重新查找/创建
  let applicantCreated, applicant;
  if (applicantId) {
    applicant        = await getApplicant(applicantId, env);
    applicantCreated = false;
    console.log(`[TR] 出金：复用 Step 0 确认的 Applicant (id=${applicantId})`);
  } else {
    ({ created: applicantCreated, applicant } = await getOrCreateApplicant(userId, {
      type: applicantType || 'individual',
      info: applicantInfo || {},
      env,
    }));
  }

  const txnInfo = {
    applicantWalletAddress,
    counterpartyWalletAddress,
    amount: parseFloat(amount),
    currencyCode,
    direction: 'out',
    ...(txnId       ? { txnId }       : {}),
    ...(cryptoChain ? { cryptoChain } : {}),
    ...(vasp        ? vasp            : {}),
  };
  const body = {
    userId,
    ttlInSecs : ttlInSecs || sdkTtlSecs,
    levelName : levelName || trLevelName,
    txnInfo,
  };
  const result = await sumsubPost('/resources/tr/sdk/init', body, env);
  result._applicant = { id: applicant.id, created: applicantCreated, type: applicantType || 'individual' };

  // 目标3：成功获取 token 后自动发邮件
  if (result.token && email) {
    const sent = await sendSDKEmail({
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
// 用于在前端页面完成身份验证（个人）/尽职调查（企业）的独立 SDK 流程，
// 与上方 travel-rule SDK（/init/out、/init/in）是两个不同的 level/流程。
router.post('/kyc/access-token', wrap(async req => {
  const { userId, applicantType, applicantInfo, ttlInSecs, env } = req.body;
  if (!userId) throw new Error('userId is required');

  const type = applicantType || 'individual';
  const { created, applicant } = await getOrCreateApplicant(userId, {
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

// POST /api/tr/init/in — 入金 SDK Token（手动测试用）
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

// GET /api/tr/txns — 查询交易列表
router.get('/txns', wrap(async req => {
  const { limit = 10, offset = 0, direction, wallet, env } = req.query;
  let path = `/resources/kyt/txns/list?limit=${limit}&offset=${offset}`;
  if (direction) path += `&direction=${direction}`;
  if (wallet)    path += `&applicantWalletAddress=${encodeURIComponent(wallet)}`;
  return sumsubGet(path, env);
}));

// GET /api/tr/txns/:txnId — 查询单条交易
router.get('/txns/:txnId', wrap(async req =>
  sumsubGet(`/resources/kyt/txns/${encodeURIComponent(req.params.txnId)}`, req.query.env)
));

// GET /api/tr/txns/:txnId/status — 查询 TR 状态
router.get('/txns/:txnId/status', wrap(async req =>
  sumsubGet(`/resources/kyt/txns/${encodeURIComponent(req.params.txnId)}/status`, req.query.env)
));

// ── Sumsub Webhook 接收 ──────────────────────────────────
const webhookStore = [];

// 更新 fbWebhookStore 中的记录（懒加载 fireblocks 模块避免循环引用）
function syncFbStore(fbTxnId, updates) {
  try {
    const fbStore = require('./fireblocks').fbWebhookStore;
    const event   = Array.isArray(fbStore) && fbStore.find(e => e.txnInfo?.txnId === fbTxnId);
    if (event) Object.assign(event, updates);
  } catch (_) { /* fireblocks 模块未初始化时静默跳过 */ }
}

// TR 状态变更处理（approved → 解冻；rejected → 保持冻结，标记）
async function handleTrStatusChange(payload) {
  const kytTxnId    = payload.kytTxnId    || null;
  const applicantId = payload.applicantId  || null;
  const approved    = payload.type === 'applicantKytTxnApproved';
  const label       = approved ? '✅ 批准' : '❌ 拒绝';

  // 按 TR txnId 查找冻结记录，找不到再按 applicantId 查找
  const entry = (kytTxnId && freezeStore.get(kytTxnId))
             || (applicantId && freezeStore.get(`app:${applicantId}`))
             || null;

  if (!entry) {
    console.log(`[TR Webhook] TR ${label} (kytTxnId=${kytTxnId}) 无对应冻结记录，无需操作`);
    return;
  }

  if (!entry.frozen) {
    console.log(`[TR Webhook] TR ${label} (fbTxnId=${entry.fbTxnId}) 已不在冻结状态，跳过`);
    return;
  }

  if (approved) {
    // ── TR 合规通过 → 解冻 Fireblocks 入金交易 ───────────
    if (!fbClient.isConfigured()) {
      console.warn('[TR Webhook] Fireblocks API 未配置，无法自动解冻，请手动处理');
      return;
    }
    try {
      await fbClient.unfreezeTransaction(entry.fbTxnId);
      entry.frozen      = false;
      entry.unfrozenAt  = new Date().toISOString();
      syncFbStore(entry.fbTxnId, { frozen: false, unfrozenAt: entry.unfrozenAt });
      console.log(`[TR Webhook] 入金交易已解冻 fbTxnId=${entry.fbTxnId} (kytTxnId=${kytTxnId})`);
    } catch (e) {
      console.error('[TR Webhook] 解冻失败:', e?.response?.data || e.message);
    }
  } else {
    // ── TR 拒绝/不匹配 → 保持冻结，标记需人工处理 ────────
    entry.trRejectedAt = new Date().toISOString();
    syncFbStore(entry.fbTxnId, { trRejected: true, trRejectedAt: entry.trRejectedAt });
    console.warn(`[TR Webhook] TR 已拒绝 (fbTxnId=${entry.fbTxnId})，交易保持冻结，请人工处理`);
  }
}

router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body));

    const sig    = req.headers['x-payload-digest'];
    const secret = config.app.webhookSecret;

    if (secret && sig) {
      const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
      if (expected !== sig) {
        console.warn('[TR Webhook] 签名验证失败');
        return res.status(403).json({ error: 'Invalid signature' });
      }
      console.log('[TR Webhook] 签名验证通过 ✅');
    }

    const payload = JSON.parse(rawBody.toString());
    webhookStore.unshift({ ...payload, _receivedAt: new Date().toISOString() });
    if (webhookStore.length > 50) webhookStore.pop();

    console.log('[TR Webhook] 接收成功:', payload.type, payload.kytTxnId || '');
    res.json({ success: true });  // 立即响应，异步处理后续逻辑

    // TR 状态变更 → 驱动 Fireblocks 冻结/解冻
    const trType = payload.type || '';
    if (trType === 'applicantKytTxnApproved' || trType === 'applicantKytTxnRejected') {
      await handleTrStatusChange(payload);
    } else if (trType === 'applicantKytTxnAwaitingUser') {
      console.log(`[TR Webhook] TR 等待对方 VASP 响应 (kytTxnId=${payload.kytTxnId})，交易保持冻结`);
    }
  } catch (e) {
    console.error('[TR Webhook] 异常:', e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// GET /api/tr/webhook/recent — 前端轮询最新事件
router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: webhookStore.slice(0, 20) });
});

// ════════════════════════════════════════════════════════
// 导出
// ════════════════════════════════════════════════════════
module.exports = router;
module.exports.service = {
  findExistingCase,
  findInboundTxn,
  getApplicant,
  getOrCreateApplicant,
  submitTravelRuleDirect,
  createInboundTravelRule,
  initInboundWebSDK,
  initWebSDKToken,
};
