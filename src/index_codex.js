require('dotenv').config();
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const crypto = require('crypto');
const axios = require('axios');

const app = express();
const PORT = process.env.PORT || 3000;
const SUMSUB_APP_TOKEN = process.env.SUMSUB_APP_TOKEN;
const SUMSUB_SECRET_KEY = process.env.SUMSUB_SECRET_KEY;
const SUMSUB_API_URL = process.env.SUMSUB_API_URL || 'https://api.sumsub.com';

app.use(express.json());
app.use(cors());
app.use(morgan('dev'));

// 静态文件（HTML 测试页面）
// Static files (HTML test pages)
app.use(express.static('public'));

// ─────────────────────────────────────────
// Sumsub API 签名工具函数
// Sumsub API signing utility function
// ─────────────────────────────────────────
function sign(method, path, body) {
  const ts = Math.floor(Date.now() / 1000).toString();

  const hmac = crypto.createHmac('sha256', SUMSUB_SECRET_KEY);
  hmac.update(ts);
  hmac.update(method.toUpperCase());
  hmac.update(path);
  if (body) hmac.update(Buffer.isBuffer(body) ? body : Buffer.from(body));

  return {
    'X-App-Token': SUMSUB_APP_TOKEN,
    'X-App-Access-Ts': ts,
    'X-App-Access-Sig': hmac.digest('hex'),
  };
}

// ─────────────────────────────────────────
// 健康检查
// Health check
// ─────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    config: {
      apiUrl: SUMSUB_API_URL,
      tokenConfigured: !!SUMSUB_APP_TOKEN,
      secretConfigured: !!SUMSUB_SECRET_KEY,
    }
  });
});

// ─────────────────────────────────────────
// 1. 初始化 Travel Rule SDK 交易
// 1. Initialize Travel Rule SDK transaction
// ─────────────────────────────────────────
app.post('/api/sumsub/tr/sdk/init', async (req, res) => {
  try {
    const {
      userId,
      txnInfo,
      ttlInSecs = '1800',
      levelName,
    } = req.body;

    if (!userId) return res.status(400).json({ success: false, error: 'userId is required' });
    if (!txnInfo || typeof txnInfo !== 'object') {
      return res.status(400).json({ success: false, error: 'txnInfo is required' });
    }

    const path = '/resources/tr/sdk/init';
    const payload = {
      userId,
      txnInfo,
      ttlInSecs: String(ttlInSecs || '1800'),
    };

    if (levelName) payload.levelName = levelName;

    const body = JSON.stringify(payload);
    const headers = {
      ...sign('POST', path, body),
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    };

    const response = await axios.post(`${SUMSUB_API_URL}${path}`, body, { headers });
    res.json({ success: true, data: response.data, request: payload });
  } catch (err) {
    console.error('travel-rule sdk init error:', err?.response?.data || err.message);
    res.status(err?.response?.status || 500).json({
      success: false,
      error: err?.response?.data || err.message,
    });
  }
});

// ─────────────────────────────────────────
// 2. 生成 AccessToken（供通用 WebSDK 使用）
// 2. Generate AccessToken (for use by the generic WebSDK)
// ─────────────────────────────────────────
app.post('/api/sumsub/access-token', async (req, res) => {
  try {
    const { userId, levelName = 'travel-rule-sdk', ttlInSecs = 600 } = req.body;
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const path = '/resources/accessTokens/sdk';
    const body = JSON.stringify({ userId, levelName, ttlInSecs });

    // body 参与签名
    // body participates in the signature
    const ts = Math.floor(Date.now() / 1000).toString();
    const hmac = crypto.createHmac('sha256', SUMSUB_SECRET_KEY);
    hmac.update(ts + 'POST' + path + body);
    const sig = hmac.digest('hex');

    const headers = {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'X-App-Token': SUMSUB_APP_TOKEN,
      'X-App-Access-Ts': ts,
      'X-App-Access-Sig': sig,
    };

    const response = await axios.post(`${SUMSUB_API_URL}${path}`, body, { headers });
    res.json({ success: true, data: response.data });
  } catch (err) {
    console.error('access-token error:', err?.response?.data || err.message);
    res.status(500).json({ success: false, error: err?.response?.data || err.message });
  }
});

// ─────────────────────────────────────────
// 3. 通过 userId 查询申请人
// 3. Query applicant by userId
// ─────────────────────────────────────────
app.get('/api/sumsub/applicant', async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const path = `/resources/applicants/-;externalUserId=${encodeURIComponent(userId)}/one`;
    const headers = {
      ...sign('GET', path),
      'Accept': 'application/json',
    };

    const response = await axios.get(`${SUMSUB_API_URL}${path}`, { headers });
    res.json({ success: true, data: response.data });
  } catch (err) {
    console.error('applicant error:', err?.response?.data || err.message);
    res.status(500).json({ success: false, error: err?.response?.data || err.message });
  }
});

// ─────────────────────────────────────────
// 4. 查询审核状态
// 4. Query review status
// ─────────────────────────────────────────
app.get('/api/sumsub/applicant/:applicantId/status', async (req, res) => {
  try {
    const { applicantId } = req.params;
    const path = `/resources/applicants/${applicantId}/requiredIdDocsStatus`;
    const headers = {
      ...sign('GET', path),
      'Accept': 'application/json',
    };

    const response = await axios.get(`${SUMSUB_API_URL}${path}`, { headers });
    res.json({ success: true, data: response.data });
  } catch (err) {
    console.error('status error:', err?.response?.data || err.message);
    res.status(500).json({ success: false, error: err?.response?.data || err.message });
  }
});

// ─────────────────────────────────────────
// 5. 查询审核详情
// 5. Query review details
// ─────────────────────────────────────────
app.get('/api/sumsub/applicant/:applicantId/review', async (req, res) => {
  try {
    const { applicantId } = req.params;
    const path = `/resources/applicants/${applicantId}/reviews/latest`;
    const headers = {
      ...sign('GET', path),
      'Accept': 'application/json',
    };

    const response = await axios.get(`${SUMSUB_API_URL}${path}`, { headers });
    res.json({ success: true, data: response.data });
  } catch (err) {
    console.error('review error:', err?.response?.data || err.message);
    res.status(500).json({ success: false, error: err?.response?.data || err.message });
  }
});

// ─────────────────────────────────────────
// 6. Webhook 接收
// 6. Webhook receiver
// ─────────────────────────────────────────
app.post('/webhooks/sumsub', express.raw({ type: '*/*' }), (req, res) => {
  try {
    const signature = req.headers['x-payload-digest'];
    const secret = process.env.WEBHOOK_SECRET;

    if (secret && signature) {
      const hmac = crypto.createHmac('sha1', secret);
      hmac.update(req.body);
      const expected = hmac.digest('hex');
      if (signature !== expected) {
        console.warn('⚠️  Webhook 签名验证失败');
        return res.status(403).json({ error: 'Invalid signature' });
      }
    }

    const payload = JSON.parse(req.body.toString());
    console.log('✅ Webhook received:', JSON.stringify(payload, null, 2));
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});

app.listen(PORT, () => {
  console.log(`✅ Server: http://localhost:${PORT}`);
  console.log(`🔑 Token: ${!!SUMSUB_APP_TOKEN} | Secret: ${!!SUMSUB_SECRET_KEY}`);
});
