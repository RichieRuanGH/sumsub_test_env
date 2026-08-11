'use strict';
/**
 * 登录网关 + 手动操作审计日志的两个请求级中间件。挂载在 src/index.js 里
 * `app.use(express.static('public'))` 之前——业务路由文件（fireblocks-routes.js 等）本身
 * 一行不改，谁登录了、要不要记审计日志完全由这里的中间件顺序决定。
 *
 * Two request-level middleware backing the login gate + manual-operation audit log. Mounted in
 * src/index.js right before `app.use(express.static('public'))` — the business route files
 * (fireblocks-routes.js, etc.) aren't touched at all; who's logged in and whether to audit-log a
 * request is decided entirely by this middleware's position in the stack.
 */
const config = require('../config');
const auditLogService = require('../services/audit-log-service');

// 不需要登录即可访问的路径：健康检查、登录页本身、登录接口、两个外部 webhook
// （Sumsub/Fireblocks 用签名校验，不是会话认证，也无法带着浏览器 session cookie 来调）。
// Paths reachable without logging in: the health check, the login page itself, the login endpoint,
// and the two external webhooks (Sumsub/Fireblocks authenticate via signature verification, not a
// browser session, and can't carry a session cookie anyway).
// /auth/me 和 /auth/logout 也在白名单里：前者是"问一下现在算不算登录"的查询接口，未登录时
// 应该正常返回 data:null 而不是被重定向；后者允许随时调用，不管当前有没有 session。
// /auth/me and /auth/logout are also allowlisted: the former is a "am I currently logged in" query
// that should return data:null normally when logged out rather than getting redirected; the latter
// is safe to call anytime regardless of whether a session currently exists.
const EXEMPT_PATHS = [
  '/health', '/login.html', '/auth/login', '/auth/logout', '/auth/me',
  '/api/tr/webhook', '/api/fireblocks/webhook',
];

function isExempt(path) {
  return EXEMPT_PATHS.some((p) => path === p || path.startsWith(`${p}/`));
}

/** AUTH_ENABLED=false 时整个中间件直接放行——见 config.js 里 auth.enabled 的注释 */
/** When AUTH_ENABLED=false, this middleware passes every request through unconditionally — see the comment on auth.enabled in config.js */
function requireAuth(req, res, next) {
  if (!config.auth.enabled) return next();
  if (isExempt(req.path)) return next();
  if (req.session?.user) return next();

  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ success: false, error: 'Not authenticated' });
  }
  return res.redirect('/login.html');
}

/**
 * 记录 /api/* 增删改请求——两个 webhook 端点显式排除（它们已有自己的事件日志表
 * fireblocks_webhook_events/travel_rule_status_events,不重复记录;而且 webhook 走的是
 * express.raw() 原始 Buffer body,塞进这里的 request_body 字段也没有意义)。注意:webhook 路径
 * 虽然在 requireAuth 的 EXEMPT_PATHS 白名单里被免登录放行,但 requireAuth 的 next() 依然会把
 * 请求交给下一个中间件——也就是这个 auditLog——所以这里必须自己再判一次 isExempt(),不能假设
 * "在白名单里就不会走到这儿"。挂 res.on('finish') 在响应结束后异步写库,不拖慢本次请求的响应
 * 时间。AUTH_ENABLED 是否开启不影响这个中间件是否记录——未登录场景下 user_id/username 就记
 * null,审计不依赖登录墙开没开。
 *
 * Records /api/* write requests — the two webhook endpoints are explicitly excluded (they already
 * have their own event-log tables — fireblocks_webhook_events/travel_rule_status_events, no need to
 * duplicate; and webhooks use express.raw()'s raw Buffer body, which wouldn't be meaningful in the
 * request_body column anyway). Note: although webhook paths are allowlisted in requireAuth's
 * EXEMPT_PATHS and skip the login check, requireAuth's next() still hands the request to the next
 * middleware — this auditLog — so this function must re-check isExempt() itself rather than
 * assuming "allowlisted in requireAuth means it never reaches here." Hooks res.on('finish') to write
 * asynchronously after the response completes, without slowing down this request's response time.
 * Whether AUTH_ENABLED is on doesn't gate whether this middleware logs — in an unauthenticated
 * scenario user_id/username are just recorded as null; auditing doesn't depend on the login wall
 * being switched on.
 */
function auditLog(req, res, next) {
  const shouldLog = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
    && req.path.startsWith('/api/')
    && !isExempt(req.path);
  if (!shouldLog) return next();

  const start = Date.now();
  res.on('finish', () => {
    auditLogService.record({
      userId: req.session?.user?.id || null,
      username: req.session?.user?.username || null,
      method: req.method,
      path: req.originalUrl,
      statusCode: res.statusCode,
      durationMs: Date.now() - start,
      requestBody: req.body,
      ip: req.ip,
    });
  });
  next();
}

module.exports = { requireAuth, auditLog };
