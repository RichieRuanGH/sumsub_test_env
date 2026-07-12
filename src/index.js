const express = require('express');
const cors    = require('cors');
const morgan  = require('morgan');
const crypto  = require('crypto');
const axios   = require('axios');
const config  = require('./config');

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

// ── Sumsub 工具（共用签名函数）────────────────────────────
// Sumsub utilities (shared signing function)
function sign(method, path, bodyStr = '') {
  const ts   = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto.createHmac('sha256', config.sumsub.secretKey);
  hmac.update(ts + method.toUpperCase() + path + bodyStr);
  return {
    'X-App-Token'      : config.sumsub.appToken,
    'X-App-Access-Ts'  : ts,
    'X-App-Access-Sig' : hmac.digest('hex'),
  };
}

// ── 1. 生成 AccessToken ───────────────────────────────────
// 1. Generate AccessToken
app.post('/api/sumsub/access-token', async (req, res) => {
  try {
    const { userId, levelName = 'basic-kyc-level', ttlInSecs = 600 } = req.body;
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const path    = '/resources/accessTokens/sdk';
    const body    = JSON.stringify({ userId, levelName, ttlInSecs });
    const headers = {
      ...sign('POST', path, body),
      'Accept'      : 'application/json',
      'Content-Type': 'application/json',
    };

    const response = await axios.post(`${config.sumsub.apiUrl}${path}`, body, { headers });
    res.json({ success: true, data: response.data });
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

    const path    = `/resources/applicants/-;externalUserId=${encodeURIComponent(userId)}/one`;
    const headers = { ...sign('GET', path), 'Accept': 'application/json' };

    const response = await axios.get(`${config.sumsub.apiUrl}${path}`, { headers });
    res.json({ success: true, data: response.data });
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
    const path    = `/resources/applicants/${applicantId}/requiredIdDocsStatus`;
    const headers = { ...sign('GET', path), 'Accept': 'application/json' };

    const response = await axios.get(`${config.sumsub.apiUrl}${path}`, { headers });
    res.json({ success: true, data: response.data });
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
    const path    = `/resources/applicants/${applicantId}/reviews/latest`;
    const headers = { ...sign('GET', path), 'Accept': 'application/json' };

    const response = await axios.get(`${config.sumsub.apiUrl}${path}`, { headers });
    res.json({ success: true, data: response.data });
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
