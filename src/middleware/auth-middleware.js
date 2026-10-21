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
  // 对手方确认链接：页面 + 公开接口，凭链接里的 token 访问单条记录（见 counterparty-confirm-routes.js）
  // Counterparty confirm link: the page + its public endpoint, single-record access by the link's token (see counterparty-confirm-routes.js)
  '/counterparty-confirm.html', '/js/counterparty-confirm.js', '/api/public/counterparty-confirm',
];

/**
 * 路径里带「回到上级目录」的写法（.. 或它的编码形式、反斜杠）：绝不放行，也不当作免登录 / 受限账号白名单里的路径。
 * 否则 `/counterparty-confirm.html/../travel-rule.html` 这类请求会因为前缀匹配被当成免登录路径，随后 express.static
 * 把 .. 解析回 public/ 下的受保护页面——登录墙就被绕过了（此前 `/login.html/../…` 就有这个问题）。
 * A path carrying a "back to the parent directory" form (.. or its encoded forms, a backslash) is never let through and
 * never counts as an exempt / restricted-role-allowed path. Otherwise a request like
 * `/counterparty-confirm.html/../travel-rule.html` would be taken as an exempt path by the prefix match and
 * express.static would then resolve the .. back to a protected page under public/ — bypassing the login wall (the
 * earlier `/login.html/../…` had the same problem).
 */
function hasTraversal(path) {
  return /(^|\/)\.\.(\/|$)/.test(path) || /%2e|%2f|%5c/i.test(path) || path.includes('\\');
}

/**
 * 路径是否免登录：写明具体文件的条目（最后一段带扩展名，如 /login.html）只做精确匹配；目录 / 路由条目（如
 * /api/tr/webhook）允许其下的子路径。含 .. 的一律不免登录。
 * Is the path login-exempt: an entry naming a concrete file (a last segment with an extension, e.g. /login.html)
 * matches exactly only; a directory / route entry (e.g. /api/tr/webhook) also allows sub-paths beneath it. Anything
 * containing .. is never exempt.
 */
function isExempt(path) {
  if (hasTraversal(path)) return false;
  return EXEMPT_PATHS.some((p) => path === p || (!/\.[A-Za-z0-9]+$/.test(p) && path.startsWith(`${p}/`)));
}

// 'counterparty_only' 角色的访问白名单：只有「已录入对手方管理」页本身、它引用的两个脚本、以及它的接口。
// 其余一律拒绝——页面请求跳回 /counterparties.html，API 请求返回 403。
// Access allowlist for the 'counterparty_only' role: the "Entered Counterparties" page itself, the two
// scripts it loads, and its APIs. Everything else is refused — page requests bounce back to
// /counterparties.html, API requests get 403.
const COUNTERPARTY_ONLY_HOME = '/counterparties.html';
const COUNTERPARTY_ONLY_PAGE_PATHS = [COUNTERPARTY_ONLY_HOME, '/js/counterparties.js', '/js/dom-utils.js'];
const COUNTERPARTY_ONLY_API_PREFIXES = ['/api/counterparties'];

/** 纯函数：该角色能否访问这个路径。role 为空（旧 session 没有 role 字段）按 admin 处理 / Pure: may this role access the path? An empty role (old sessions have none) counts as admin */
function isAllowedForRole(role, path) {
  if (!role || role === 'admin') return true;
  if (role !== 'counterparty_only') return false;
  if (hasTraversal(path)) return false;
  if (COUNTERPARTY_ONLY_PAGE_PATHS.includes(path)) return true;
  return COUNTERPARTY_ONLY_API_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

/** AUTH_ENABLED=false 时整个中间件直接放行——见 config.js 里 auth.enabled 的注释 */
/** When AUTH_ENABLED=false, this middleware passes every request through unconditionally — see the comment on auth.enabled in config.js */
function requireAuth(req, res, next) {
  if (!config.auth.enabled) return next();
  if (isExempt(req.path)) return next();
  const user = req.session?.user;
  if (user) {
    if (isAllowedForRole(user.role, req.path)) return next();
    if (req.path.startsWith('/api/')) {
      return res.status(403).json({ success: false, error: 'Forbidden for this account' });
    }
    return res.redirect(COUNTERPARTY_ONLY_HOME);
  }

  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ success: false, error: 'Not authenticated' });
  }
  // 带上 next：登录成功后回到原来要去的页面（login.html 会校验 next 只能是本站相对路径）
  // Carries next so a successful login returns to the page originally requested (login.html validates
  // that next is a same-site relative path)
  const next_ = req.method === 'GET' ? `?next=${encodeURIComponent(req.originalUrl)}` : '';
  return res.redirect(`/login.html${next_}`);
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

module.exports = { requireAuth, auditLog, isAllowedForRole, isExempt };
