'use strict';
/**
 * 登录/登出/当前用户查询。路由前缀：/auth（挂载于 index.js，注意不是 /api/auth——
 * /auth/login 本身必须在登录墙的白名单里才能被未登录用户调用，见 auth-middleware.js 的
 * EXEMPT_PATHS，放在 /api 之外更清楚地表明这组路由跟其它业务 API 不是一回事）。
 *
 * Login/logout/current-user routes. Route prefix: /auth (mounted in index.js — deliberately not
 * /api/auth: /auth/login itself must be in the login wall's allowlist so an unauthenticated user
 * can call it, see EXEMPT_PATHS in auth-middleware.js; keeping it outside /api also makes clear
 * this route group isn't just another business API).
 */
const express = require('express');
const userPersist = require('../services/user-persistence-service');
const auditLogService = require('../services/audit-log-service');

const router = express.Router();

// POST /auth/login — body: { username, password }
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ success: false, error: 'username/password required' });

    const user = await userPersist.verifyPassword(username, password);
    if (!user) return res.status(401).json({ success: false, error: 'Invalid username or password' });

    req.session.user = user;
    // 登录本身不在 /api/* 下，不会被 auth-middleware.js 的 auditLog() 通用中间件记录，
    // 但登录这类安全事件本身值得单独补一条审计记录。
    // Login itself isn't under /api/*, so it won't be captured by auth-middleware.js's generic
    // auditLog() middleware — but a security event like this is worth its own explicit audit entry.
    await auditLogService.record({
      userId: user.id, username: user.username, method: 'POST', path: '/auth/login',
      statusCode: 200, ip: req.ip,
    });
    res.json({ success: true, data: user });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// POST /auth/logout — 立即销毁 session，不做宽限期
// POST /auth/logout — destroys the session immediately, no grace period
router.post('/logout', async (req, res) => {
  const user = req.session?.user || null;
  req.session.destroy((err) => {
    if (user) {
      auditLogService.record({
        userId: user.id, username: user.username, method: 'POST', path: '/auth/logout',
        statusCode: 200, ip: req.ip,
      });
    }
    if (err) return res.status(500).json({ success: false, error: err.message });
    res.json({ success: true });
  });
});

// GET /auth/me — 供前端渲染顶部"登录为 X"；未登录返回 data:null（不是 401——这个接口本身
// 就是用来"问一下现在算不算登录"的，查询动作不该报错）
// GET /auth/me — used by the frontend to render "logged in as X" at the top; returns data:null when
// not logged in (not a 401 — this endpoint's whole purpose is "am I currently logged in", the query
// itself shouldn't error)
router.get('/me', (req, res) => {
  res.json({ success: true, data: req.session?.user || null });
});

module.exports = router;
