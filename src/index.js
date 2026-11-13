const express = require('express');
const cors    = require('cors');
const morgan  = require('morgan');
const axios   = require('axios');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const config  = require('./config');
const { sumsubGet, sumsubPost } = require('./services/sumsub-client');
const freezeStore = require('./services/freeze-store');
const inboundFreezePersist = require('./services/inbound-freeze-persistence-service');
const fireblocksWorkspaceService = require('./services/fireblocks-workspace-service');
const { requireAuth, auditLog } = require('./middleware/auth-middleware');
const authRoutes = require('./routes/auth-routes');

const app  = express();
const PORT = config.app.port;

// ── 中间件 ────────────────────────────────────────────────
// Middleware
// /api/tr/webhook 和 /api/fireblocks/webhook 需要 raw body，其余用 JSON
// /api/tr/webhook and /api/fireblocks/webhook need raw body, others use JSON
app.use((req, res, next) => {
  if (req.path.startsWith('/api/tr/webhook') || req.path.startsWith('/api/fireblocks/webhook')) return next();
  express.json()(req, res, next);
});

// 登录网关 + 手动操作审计日志（AUTH_ENABLED=false 时 requireAuth 直接放行，见 config.js 里
// auth.enabled 的注释）。插在 express.static 之前，让静态页面（travel-rule.html 等）也一并
// 受登录墙保护，不是只挡 /api/*。
// Login gate + manual-operation audit log (when AUTH_ENABLED=false, requireAuth passes everything
// through unconditionally — see the comment on auth.enabled in config.js). Inserted before
// express.static so static pages (travel-rule.html, etc.) are also covered by the login wall, not
// just /api/*.
//
// session/authRoutes 只在 AUTH_ENABLED=true 时才挂载——express-session 每次请求都要读写
// PgSession 的连接池，如果无条件挂载，AUTH_ENABLED=false 时也会对每个请求（包括两个 webhook）
// 尝试连数据库，DATABASE_URL 没配置的部署就会被这个新功能拖下水，违反"不影响现有逻辑"。
// requireAuth/auditLog 本身不碰数据库（前者关了直接 next()，后者内部已有
// dbClient.isConfigured() 兜底），可以放心无条件挂载。
// session/authRoutes are only mounted when AUTH_ENABLED=true — express-session touches PgSession's
// connection pool on every request; mounting it unconditionally would mean AUTH_ENABLED=false
// deployments (including the two webhooks) also attempt a DB connection on every request, dragging
// down any deployment that doesn't have DATABASE_URL configured — violating "don't affect existing
// logic". requireAuth/auditLog themselves never touch the database (the former just calls next()
// when disabled, the latter already guards on dbClient.isConfigured() internally), so they're safe
// to mount unconditionally.
if (config.auth.enabled) {
  if (config.auth.behindReverseProxy) app.set('trust proxy', 1);
  app.use(session({
    store: new PgSession({ conString: config.database.url, tableName: 'session', createTableIfMissing: false }),
    secret: config.auth.sessionSecret,
    resave: false,
    saveUninitialized: false,
    rolling: true, // 每次请求都刷新过期时间——实现"闲置 N 分钟自动登出"，而不是固定 N 分钟后到期
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.auth.cookieSecure,
      maxAge: config.auth.idleTimeoutMins * 60 * 1000,
    },
  }));
  app.use('/auth', authRoutes);
} else {
  // 登录墙关闭时打醒目告警——这是"检测"而非"防护"，不改变任何行为（默认值仍为关闭，
  // 见 config.js 里 auth.enabled 的注释），只是不让它继续静默降级。
  //
  // 背景（2026-08-19 审查）：AUTH_ENABLED 的取值链路上有两处 fail-open 叠加——
  //   1. scripts/render-env-from-secrets.sh:98 `AUTH_ENABLED="${AUTH_ENABLED:-false}"`
  //      Secrets 的 APP_SETTINGS JSON 里缺这个键、键名拼错、或该机器上没有 jq
  //      （json_get 的 2>/dev/null 会吞掉错误并返回空串）时，一律渲染成 false
  //   2. config.js 的 `process.env.AUTH_ENABLED === 'true'`，非精确 'true' 一律为 false
  // 两处都不报错，结果是"Secrets 少一个键 → 整站匿名开放，且服务照常启动、webhook 照常工作、
  // 页面照常打开"，没有任何迹象。这段日志就是唯一的迹象。
  //
  // Prints a prominent warning when the login wall is off — this is *detection*, not protection:
  // it changes no behavior (the default is still off, see the comment on auth.enabled in
  // config.js), it only stops the degradation from being silent.
  //
  // Background (2026-08-19 review): the AUTH_ENABLED resolution chain has two stacked fail-opens —
  //   1. scripts/render-env-from-secrets.sh:98 `AUTH_ENABLED="${AUTH_ENABLED:-false}"` renders
  //      false whenever the APP_SETTINGS secret JSON is missing the key, has it misspelled, or jq
  //      is absent on the machine (json_get's 2>/dev/null swallows the error and returns an empty
  //      string)
  //   2. config.js's `process.env.AUTH_ENABLED === 'true'` — anything not exactly 'true' is false
  // Neither errors out, so "one missing key in Secrets" silently means "the whole site is
  // anonymously accessible", while the service still starts, webhooks still work, and pages still
  // load. This log is the only signal that it happened.
  console.warn('🚨 ══════════════════════════════════════════════════════════');
  console.warn('🚨  AUTH_ENABLED 未开启 —— 登录墙已关闭');
  console.warn('🚨  所有 /api/* 与静态页面均可匿名访问，包括：');
  console.warn('🚨    • POST /api/tr/credentials        (Sumsub 凭证增删改)');
  console.warn('🚨    • POST /api/fireblocks/workspaces (Fireblocks 私钥增删改)');
  console.warn('🚨    • POST /api/fireblocks/unfreeze   (解冻任意交易)');
  console.warn('🚨    • GET  /api/audit-log             (审计日志本身)');
  console.warn('🚨  若非本地开发，这是配置事故：请检查 Secrets 的');
  console.warn('🚨  APP_SETTINGS.AUTH_ENABLED，以及部署机上 jq 是否可用');
  console.warn('🚨 ══════════════════════════════════════════════════════════');
}
app.use(requireAuth);
app.use(auditLog);

app.use(express.static('public'));
app.use(cors());
// 访问日志里把 ?token=… 打码：对手方确认链接的 token 就是访问凭证，不能留在容器日志里
// Mask ?token=… in the access log: the counterparty confirm link's token is the access credential
// and must not linger in container logs
morgan.token('url', req => (req.originalUrl || req.url || '').replace(/([?&]token=)[^&]*/g, '$1***'));
app.use(morgan('dev'));

// ── 路由 ─────────────────────────────────────────────────
// Routes
const fireblocksRouter    = require('./routes/fireblocks-routes');
const trRouter            = require('./routes/tr-routes');
const walletRouter        = require('./routes/wallet-routes');
const companyClientRouter = require('./routes/company-client-routes');
const counterpartyDirectoryRouter = require('./routes/counterparty-directory-routes');
const counterpartyConfirmRouter   = require('./routes/counterparty-confirm-routes');
const mailSettingsRouter   = require('./routes/mail-settings-routes');
const levelSettingsRouter  = require('./routes/level-settings-routes');
const auditLogRouter       = require('./routes/audit-log-routes');
app.use('/api/fireblocks', fireblocksRouter);
app.use('/api/tr', trRouter);
app.use('/api/wallet', walletRouter);
app.use('/api/company-clients', companyClientRouter);
app.use('/api/counterparties', counterpartyDirectoryRouter);
// 免登录公开接口（auth-middleware.js 的 EXEMPT_PATHS 放行），只能凭链接 token 读写单条记录
// Login-free public endpoints (allowlisted in auth-middleware.js's EXEMPT_PATHS), single-record access via the link token only
app.use('/api/public/counterparty-confirm', counterpartyConfirmRouter);
app.use('/api/mail-settings', mailSettingsRouter);
app.use('/api/level-settings', levelSettingsRouter);
app.use('/api/audit-log', auditLogRouter);

// ── 健康检查 ──────────────────────────────────────────────
// Health check
app.get('/health', (req, res) => {
  res.json({
    status   : 'ok',
    timestamp: new Date().toISOString(),
    config   : {
      apiUrl          : config.sumsub.apiUrl,
      tokenConfigured : !!config.sumsub.appToken,
      secretConfigured: !!config.sumsub.secretKey,
      // 供监控探测登录墙是否意外关闭（见上方 else 分支的告警说明）。/health 本身在
      // auth-middleware.js 的 EXEMPT_PATHS 里免登录开放，但这个字段不构成额外信息泄露：
      // 登录墙一旦关闭，攻击者直接请求任意 /api/* 端点就能立刻发现，无需靠这里探知；
      // 而它带来的收益是监控可以主动告警，不必等人去翻启动日志。
      // Lets monitoring detect an unintentionally disabled login wall (see the warning in the else
      // branch above). /health is itself login-exempt via EXEMPT_PATHS in auth-middleware.js, but
      // this field leaks nothing extra: once the login wall is off, an attacker learns the same
      // thing by simply hitting any /api/* endpoint — while the upside is that monitoring can alert
      // proactively instead of someone having to read startup logs.
      authEnabled     : config.auth.enabled,
    },
  });
});

// ── Sumsub 端点（签名逻辑已委托给 services/sumsub-client → modules/src/sumsub-auth）
// Sumsub endpoints (signing delegated to services/sumsub-client → modules/src/sumsub-auth)

// ── 1. 生成 AccessToken ───────────────────────────────────
// 1. Generate AccessToken
app.post('/api/sumsub/access-token', async (req, res) => {
  try {
    const { userId, levelName = 'basic-kyc-level', ttlInSecs = 600 } = req.body;
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const data = await sumsubPost('/resources/accessTokens/sdk', { userId, levelName, ttlInSecs });
    res.json({ success: true, data });
  } catch (err) {
    console.error('access-token error:', err?.response?.data || err.message);
    res.status(500).json({ success: false, error: err?.response?.data || err.message });
  }
});

// ── 2. 查询申请人（by userId）────────────────────────────
// 2. Query applicant (by userId)
app.get('/api/sumsub/applicant', async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const data = await sumsubGet(`/resources/applicants/-;externalUserId=${encodeURIComponent(userId)}/one`);
    res.json({ success: true, data });
  } catch (err) {
    console.error('applicant error:', err?.response?.data || err.message);
    res.status(500).json({ success: false, error: err?.response?.data || err.message });
  }
});

// ── 3. 查询审核状态 ───────────────────────────────────────
// 3. Query review status
app.get('/api/sumsub/applicant/:applicantId/status', async (req, res) => {
  try {
    const { applicantId } = req.params;
    const data = await sumsubGet(`/resources/applicants/${applicantId}/requiredIdDocsStatus`);
    res.json({ success: true, data });
  } catch (err) {
    console.error('status error:', err?.response?.data || err.message);
    res.status(500).json({ success: false, error: err?.response?.data || err.message });
  }
});

// ── 4. 查询审核详情 ───────────────────────────────────────
// 4. Query review details
app.get('/api/sumsub/applicant/:applicantId/review', async (req, res) => {
  try {
    const { applicantId } = req.params;
    const data = await sumsubGet(`/resources/applicants/${applicantId}/reviews/latest`);
    res.json({ success: true, data });
  } catch (err) {
    console.error('review error:', err?.response?.data || err.message);
    res.status(500).json({ success: false, error: err?.response?.data || err.message });
  }
});

// ── 5. 获取 ngrok 公网 URL ────────────────────────────────
// 5. Get ngrok public URL
app.get('/api/ngrok-url', async (req, res) => {
  try {
    const response = await axios.get('http://ngrok:4040/api/tunnels');
    const url = response.data?.tunnels?.[0]?.public_url || null;
    res.json({ success: true, url });
  } catch (e) {
    res.json({ success: false, url: null, error: e.message });
  }
});

// ── 全局错误处理 ──────────────────────────────────────────
// Global error handling
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});

// 启动前先把仍处于冻结状态的入金记录从数据库重新加载回 freeze-store.js 的内存 Map，
// 使冻结映射能跨重启存活——放在 app.listen 之前 await，避免 rehydrate 完成前就开始接收
// webhook 请求导致刚重启这一小段时间内收到的审核结果 webhook 因内存暂时是空的而查不到
// 对应记录（见 inbound-freeze-persistence-service.js 头部注释）。
// Reload still-frozen inbound records from the database back into freeze-store.js's in-memory Map
// before starting the server, letting the freeze mapping survive a restart — awaited before
// app.listen so the server doesn't start accepting webhook requests before rehydration finishes
// (otherwise a review-outcome webhook arriving in that brief window right after restart could fail
// to find its record because the in-memory map is still empty; see the header comment in
// inbound-freeze-persistence-service.js).
// 给启动期一次性数据库预热调用加有限重试——docker-compose 的 depends_on/healthcheck 只保护
// "整体一起 up/restart" 这种场景，单独 `docker restart <container>` 之类的操作不会触发依赖等待，
// postgres 短暂不可达（网络抖动、自身正在重启）时仍可能撞见同样的问题。之前两个容器同时重启时
// 已经实际复现过 rehydrateFreezeStore() 因为这个原因静默失败、内存里的冻结记录/Workspace 凭证
// 缓存加载成空的问题（且没有任何后续重试，直到下次手动重启才会恢复），所以额外在应用层兜底一次。
// 有限次数（而不是无限重试）：真的长期连不上数据库时，这些功能本来就该在"数据库不可用"下优雅降级
// 启动，而不是无限期卡住服务器不对外提供服务。
// Adds bounded retry to the startup-time one-shot database warm-up calls — docker-compose's
// depends_on/healthcheck only protects the "bring everything up/restart together" case; a standalone
// `docker restart <container>` bypasses dependency waiting entirely, and postgres can still be
// briefly unreachable (network blip, postgres itself mid-restart). This previously actually
// reproduced rehydrateFreezeStore() silently failing for this exact reason when both containers
// restarted together, leaving the in-memory freeze-record/Workspace-credential caches loaded empty
// (with no further retry until the next manual restart) — so this adds an application-level backstop.
// Bounded (not infinite) retries: if the database is genuinely down long-term, these features should
// still gracefully degrade and let the server start, not block it from ever serving traffic.
async function retryOnStartup(fn, label, attempts = 5, delayMs = 2000) {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i === attempts) throw e;
      console.warn(`[Startup] ${label} 第 ${i}/${attempts} 次尝试失败，${delayMs}ms 后重试:`, e.message);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function rehydrateFreezeStore() {
  const rows = await inboundFreezePersist.listActive();
  for (const row of rows) {
    const entry = {
      fbTxnId: row.fb_txn_id, direction: row.direction, frozenAt: row.frozen_at,
      frozen: true, workspaceId: row.workspace_id || null,
      applicantId: row.applicant_id || null, kytTxnId: row.kyt_txn_id || null,
    };
    // 'fb:' key 保证每条记录重启后仍可被 freeze-store.js 的 findPendingByApplicantId() 稳定枚举到，
    // 不会因为同一 applicantId 下另一条记录的 'app:' 兜底 key 被覆盖而彻底丢失
    // （见 freeze-store.js 头部注释、freeze-coordinator-service.js 的 kytTxnId 消歧绑定逻辑）
    // The 'fb:' key guarantees every record stays reliably enumerable via freeze-store.js's
    // findPendingByApplicantId() after a restart, even if another record under the same
    // applicantId has clobbered the shared 'app:' fallback key (see the header comment in
    // freeze-store.js and the kytTxnId disambiguation-binding logic in freeze-coordinator-service.js)
    freezeStore.set(`fb:${row.fb_txn_id}`, entry);
    if (row.kyt_txn_id)   freezeStore.set(row.kyt_txn_id, entry);
    if (row.applicant_id) freezeStore.set(`app:${row.applicant_id}`, entry);
  }
  if (rows.length) console.log(`[Startup] 已从数据库重新加载 ${rows.length} 条活跃冻结记录`);
}

Promise.all([
  retryOnStartup(rehydrateFreezeStore, '重新加载冻结记录')
    .catch((e) => console.warn('[Startup] 重新加载冻结记录失败，继续启动:', e.message)),
  // 同样在 app.listen 之前 await 完成——Fireblocks Workspace 凭证解析全程是同步调用链
  // （见 fireblocks-client.js 头部注释），缓存必须在开始接收请求前就绪，否则启动后第一批
  // webhook/API 请求会短暂查不到刚重启前就已存在的 Workspace 凭证
  // Also awaited before app.listen — Fireblocks Workspace credential resolution is a fully
  // synchronous call chain (see the header comment in fireblocks-client.js), so the cache must be
  // ready before the server starts accepting requests, otherwise the first batch of webhook/API
  // requests right after a restart could briefly fail to find Workspace credentials that existed
  // before the restart
  retryOnStartup(() => fireblocksWorkspaceService.reloadCache(), 'Fireblocks Workspace 缓存加载')
    .catch((e) => console.warn('[Startup] 加载 Fireblocks Workspace 缓存失败，继续启动:', e.message)),
  // Fireblocks 资产/链公共对照表（主网 + 测试网两套，存数据库）载入内存。同样在 app.listen 之前完成：转换函数是同步的、
  // 只读这份内存镜像，必须在第一批 webhook 到达前就绪。载入失败不阻止启动（转换退回内置原生资产表，认不出的原样通过）。
  // Loads the Fireblocks asset/chain public lookup tables (mainnet + testnet, stored in the database) into memory.
  // Also done before app.listen: the conversion function is synchronous and only reads this in-memory mirror, so it
  // must be ready before the first webhooks arrive. A load failure doesn't block startup (conversion falls back to
  // the built-in native-asset table, unrecognised ids pass through unchanged).
  retryOnStartup(() => require('./services/asset-code-service').loadFromDb(), 'Fireblocks 资产对照表加载')
    .catch((e) => console.warn('[Startup] 加载 Fireblocks 资产对照表失败，继续启动:', e.message)),
])
  .finally(() => {
    app.listen(PORT, () => {
      console.log(`✅ Server: http://localhost:${PORT}`);
      console.log(`🔑 Token: ${!!config.sumsub.appToken} | Secret: ${!!config.sumsub.secretKey}`);
      // 入金陌生发送方「超过 N 天仍未白名单」的提醒（INBOUND_REMINDER_DAYS，默认 3，0 关闭）
      // Reminder for inbound unknown senders still "not whitelisted after N days" (INBOUND_REMINDER_DAYS, default 3, 0 disables)
      require('./services/inbound-whitelist-service').startReminderScheduler();
      // assetId → 通用币种代码 + 链 的转换器：公共对照表已在上面 app.listen 之前载入内存；这里启动"每周刷新"的检查
      // （首次启动表是空的、或已超过一周，才会向 Fireblocks 分页批量拉取一次，约 3 到 4 次请求；平时只读数据库不发请求）
      // assetId -> generic currency code + chain converter: the public lookup tables were already loaded into memory
      // before app.listen above; this starts the "weekly refresh" check (only on a first start with empty tables, or
      // once past a week, does it bulk-fetch from Fireblocks — about 3 to 4 requests; otherwise it only reads the
      // database and sends nothing)
      require('./services/asset-code-service').startRefreshScheduler();
    });
  });
