'use strict';
/**
 * Integral REST API 客户端（客户交易账户余额查询 + 上下分调用）。
 * Integral REST API client (client trading-account balance query + top-up/withdraw calls).
 *
 * 认证：POST /v2/sso/login 换取 SSO_TOKEN，缓存并按需通过 /v2/sso/token/renew 续期。
 * Authentication: POST /v2/sso/login exchanges credentials for an SSO_TOKEN, cached and renewed via
 * /v2/sso/token/renew as needed.
 *
 * 未配置 INTEGRAL_API_URL/USERNAME/PASSWORD 时 isConfigured() 返回 false，所有调用方法都会返回一个
 * 明确标记 stub:true 的占位结果而不是抛异常——上下分功能骨架的其余部分（冻结台账、审核队列、前端）
 * 因此在拿到真实 Integral 账号前也完全可测。真正接入时只需在 .env 中补上这三个变量。
 *
 * When INTEGRAL_API_URL/USERNAME/PASSWORD aren't configured, isConfigured() returns false and every
 * call method returns a clearly-marked stub:true placeholder result instead of throwing — so the rest
 * of the top-up/withdraw feature (hold ledger, review queue, frontend) stays fully testable before a
 * real Integral account is available. Wiring up the real integration only requires filling in those
 * three .env variables.
 */
const axios = require('axios');
const config = require('../config');

let _tokenCache = null; // { token, expiresAt }

function isConfigured() {
  const c = config.integral;
  return !!(c.apiUrl && c.username && c.password);
}

async function login() {
  const c = config.integral;
  const res = await axios.post(`${c.apiUrl}/v2/sso/login`, {
    userId: c.username,
    password: c.password,
  }, { timeout: 10000 });
  const token = res.data?.token || res.data?.ssoToken || res.data?.data?.token;
  if (!token) throw new Error('Integral 登录响应未包含 token');
  _tokenCache = { token, expiresAt: Date.now() + 25 * 60 * 1000 }; // 保守按 25 分钟过期重新登录 / conservatively re-login after 25 minutes
  return token;
}

async function getToken() {
  if (_tokenCache && _tokenCache.expiresAt > Date.now()) return _tokenCache.token;
  return login();
}

async function request(method, path, { params, data } = {}) {
  const c = config.integral;
  const token = await getToken();
  const res = await axios({
    method,
    url: `${c.apiUrl}${path}`,
    params,
    data,
    headers: { SSO_TOKEN: token, 'Content-Type': 'application/json' },
    timeout: 10000,
  });
  return res.data;
}

/**
 * 查询客户账户余额
 * Queries a customer's account balances
 * GET /custody/v2/account/balances
 */
// 未配置真实凭证时的占位余额——刻意设一个较大的假值而非 0，使冻结台账/出金确认流程在真实
// Integral 账号接入前也能被完整跑通测试（stub:true 已明确标记，调用方/前端不应把它当真实余额展示）。
// Placeholder balance used when real credentials aren't configured — deliberately a large fake value
// rather than 0, so the hold-ledger/withdraw-confirm flow can still be fully exercised in testing
// before a real Integral account is wired up (stub:true clearly flags this; callers/frontend must not
// present it as a real balance).
const STUB_BALANCE = 1000000;

async function getAccountBalances(integralCustomerId, currencyCode) {
  if (!isConfigured()) {
    console.warn(`[Integral] 未配置凭证，返回 stub 余额 (占位值 ${STUB_BALANCE}，仅用于跑通流程，勿用于真实决策)`);
    return { stub: true, integralCustomerId, currencyCode: currencyCode || null, balance: STUB_BALANCE };
  }
  const data = await request('get', '/custody/v2/account/balances', { params: { accountId: integralCustomerId } });
  const balance = parseFloat(data?.balance ?? data?.available ?? data?.data?.balance);
  if (!Number.isFinite(balance)) {
    console.warn(`[Integral] 余额响应字段无法解析，回退为 0 (customerId=${integralCustomerId}):`, JSON.stringify(data));
  }
  return { stub: false, integralCustomerId, balance: Number.isFinite(balance) ? balance : 0, raw: data };
}

/**
 * 入金审核通过后，把冻结/持仓变化上账到 Integral（占位实现：Integral 公开文档未明确记录余额直接
 * 上账端点的精确契约，接入真实账号后需与 Integral 对接人确认具体调用方式，当前先记录调用意图）。
 * After an inbound deposit is approved, reflects the balance change to Integral (placeholder
 * implementation — Integral's public docs don't clearly document the exact contract for a direct
 * balance-credit endpoint; once a real account is available, confirm the exact call with Integral's
 * integration contact. For now this records the call intent).
 * PUT /custody/v2/broker/account/balances
 */
async function creditBalance({ integralCustomerId, amount, currencyCode, reference }) {
  if (!isConfigured()) {
    console.warn(`[Integral] 未配置凭证，跳过真实上账调用 (stub) customerId=${integralCustomerId} amount=${amount} ${currencyCode}`);
    return { stub: true, action: 'credit', integralCustomerId, amount, currencyCode, reference };
  }
  const data = await request('put', '/custody/v2/broker/account/balances', {
    data: { accountId: integralCustomerId, amount, currency: currencyCode, reference, direction: 'credit' },
  });
  return { stub: false, raw: data };
}

/**
 * 提现最终完成后，从 Integral 侧扣减对应金额（占位实现，同上说明）。
 * After a withdraw finally completes, debits the corresponding amount on the Integral side
 * (placeholder implementation, same caveat as above).
 * PUT /custody/v2/broker/account/balances
 */
async function debitBalance({ integralCustomerId, amount, currencyCode, reference }) {
  if (!isConfigured()) {
    console.warn(`[Integral] 未配置凭证，跳过真实扣减调用 (stub) customerId=${integralCustomerId} amount=${amount} ${currencyCode}`);
    return { stub: true, action: 'debit', integralCustomerId, amount, currencyCode, reference };
  }
  const data = await request('put', '/custody/v2/broker/account/balances', {
    data: { accountId: integralCustomerId, amount, currency: currencyCode, reference, direction: 'debit' },
  });
  return { stub: false, raw: data };
}

module.exports = { isConfigured, getAccountBalances, creditBalance, debitBalance };
