'use strict';
/**
 * 手动操作审计日志查询。路由前缀：/api/audit-log（挂载于 index.js）。
 * 挂在 /api/* 下是有意的——AUTH_ENABLED=true 时 requireAuth 中间件本来就会挡住所有 /api/*
 * 未登录请求，这个查询接口不需要再单独加一层权限判断；GET 请求本身也不会被 auditLog 中间件
 * 记录（只记 POST/PUT/PATCH/DELETE），查看日志这个动作不会把自己也变成一条日志。
 *
 * Manual-operation audit log queries. Route prefix: /api/audit-log (mounted in index.js). Deliberately
 * placed under /api/* — when AUTH_ENABLED=true, the requireAuth middleware already blocks every
 * unauthenticated /api/* request, so this query endpoint doesn't need its own separate permission
 * check; a GET request also isn't captured by the auditLog middleware (only POST/PUT/PATCH/DELETE
 * are), so viewing the log doesn't create a log entry about itself.
 */
const express = require('express');
const auditLogService = require('../services/audit-log-service');

const router = express.Router();

// GET /api/audit-log?limit=&userId=&path= — 最近的手动操作记录，默认最新 100 条
// GET /api/audit-log?limit=&userId=&path= — recent manual-operation records, most recent 100 by default
router.get('/', async (req, res) => {
  try {
    const items = await auditLogService.list({
      limit: req.query.limit ? parseInt(req.query.limit) : 100,
      userId: req.query.userId ? parseInt(req.query.userId) : undefined,
      path: req.query.path || undefined,
    });
    res.json({ success: true, data: items });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

module.exports = router;
