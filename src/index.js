const express = require('express');
const cors    = require('cors');
const morgan  = require('morgan');
const axios   = require('axios');
const config  = require('./config');
const { sumsubGet, sumsubPost } = require('./services/sumsub-client');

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

app.use(express.static('public'));
app.use(cors());
app.use(morgan('dev'));

// ── 路由 ─────────────────────────────────────────────────
// Routes
const fireblocksRouter = require('./routes/fireblocks-routes');
const trRouter         = require('./routes/tr-routes');
const walletRouter     = require('./routes/wallet-routes');
app.use('/api/fireblocks', fireblocksRouter);
app.use('/api/tr', trRouter);
app.use('/api/wallet', walletRouter);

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

app.listen(PORT, () => {
  console.log(`✅ Server: http://localhost:${PORT}`);
  console.log(`🔑 Token: ${!!config.sumsub.appToken} | Secret: ${!!config.sumsub.secretKey}`);
});
