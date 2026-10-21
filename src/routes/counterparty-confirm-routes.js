'use strict';
/**
 * 对手方确认链接的公开接口（免登录，见 auth-middleware.js 的 EXEMPT_PATHS）。
 * 路由前缀：/api/public/counterparty-confirm（挂载于 index.js）
 * Public endpoints behind the counterparty confirm link (login-free, see EXEMPT_PATHS in
 * auth-middleware.js). Route prefix: /api/public/counterparty-confirm (mounted in index.js).
 *
 * 访问凭证只有链接里的 token：它只能读写那一条记录，返回视图只含白名单字段（见
 * counterparty-confirm-service.js 的 buildPublicView）。因为免登录，这里额外做按 IP 的简单限流，
 * 防止暴力猜 token 和刷接口（token 本身是 256 位随机数，限流是纵深防御）。
 * The only credential is the token in the link: it can read/write that single record only, and the
 * returned view carries whitelisted fields only (see buildPublicView in counterparty-confirm-service.js).
 * Since it's login-free, a simple per-IP rate limit is added on top, against token brute-forcing and
 * hammering (the token is a 256-bit random value; the limit is defense in depth).
 */
const express = require('express');
const confirmService = require('../services/counterparty-confirm-service');

const router = express.Router();

/**
 * 访客 IP：部署在 Cloudflare → Caddy 之后时，app 看到的 req.ip 是 Cloudflare 边缘节点（或本机 / docker 网关）
 * 的地址，所有访客会共用同一个限流桶（一个人刷满额度就把别人也挡在外面）；Cloudflare 会把真实访客 IP
 * 放进 CF-Connecting-IP，优先用它，没有再退回 req.ip。该头在源站被直接访问时可以伪造——这里只用于限流
 * 分桶和提交时的 IP 记录，不参与任何授权（授权只看 256 位 token），所以可接受。
 * Visitor IP: behind Cloudflare -> Caddy, req.ip is a Cloudflare edge node's (or the host's / docker
 * gateway's) address, so every visitor would share one rate-limit bucket (one person using up the
 * quota locks everyone else out); Cloudflare puts the real visitor IP in CF-Connecting-IP, which is
 * preferred, falling back to req.ip. That header can be forged when the origin is hit directly — it's
 * only used for rate-limit bucketing and the submit-time IP record, never for authorization (which
 * rests on the 256-bit token alone), so that's acceptable.
 */
function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && /^[0-9a-fA-F.:]{3,45}$/.test(cf.trim())) return cf.trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 30;
const hits = new Map(); // ip -> 窗口内的请求时间戳 / request timestamps within the window

function rateLimit(req, res, next) {
  const ip = clientIp(req);
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_WINDOW) {
    hits.set(ip, recent);
    return res.status(429).json({ success: false, error: 'Too many requests. Please try again in a minute.' });
  }
  recent.push(now);
  hits.set(ip, recent);
  next();
}

// 定期清理空闲 IP 的记录，避免 Map 无限增长；unref 让它不阻止进程退出
// Periodically drops idle IPs so the Map doesn't grow without bound; unref so it never blocks process exit
setInterval(() => {
  const now = Date.now();
  for (const [ip, ts] of hits) {
    if (!ts.some(t => now - t < WINDOW_MS)) hits.delete(ip);
  }
}, WINDOW_MS).unref();

const STATE_RESPONSE = {
  invalid  : [404, 'This link is not valid.'],
  expired  : [410, 'This link has expired. Please contact us to receive a new one.'],
  submitted: [409, 'This record has already been confirmed. Thank you.'],
};

function replyState(res, state) {
  const [status, error] = STATE_RESPONSE[state] || STATE_RESPONSE.invalid;
  return res.status(status).json({ success: false, state, error });
}

router.use(rateLimit);

// GET /api/public/counterparty-confirm?token=… — 取这条记录的确认页数据
router.get('/', async (req, res) => {
  try {
    const r = await confirmService.getByToken(req.query.token);
    if (r.state !== 'ok') return replyState(res, r.state);
    res.json({ success: true, data: r.view });
  } catch (e) {
    console.error('[Counterparty Confirm Route] GET 失败:', e.message);
    res.status(500).json({ success: false, error: 'Something went wrong. Please try again later.' });
  }
});

// POST /api/public/counterparty-confirm — 提交确认。body: { token, counterpartyType, firstName, lastName,
// firstNameEn?, lastNameEn?, fullName, fullNameEn?, clientNotifyEmail }
router.post('/', async (req, res) => {
  try {
    const r = await confirmService.submit(req.body?.token, req.body, clientIp(req));
    if (r.state !== 'done') return replyState(res, r.state);
    res.json({ success: true, outcome: r.outcome });
  } catch (e) {
    if (e instanceof confirmService.ConfirmValidationError) {
      return res.status(400).json({ success: false, state: 'validation', error: e.message });
    }
    console.error('[Counterparty Confirm Route] POST 失败:', e.message);
    res.status(500).json({ success: false, error: 'Something went wrong. Please try again later.' });
  }
});

module.exports = router;
