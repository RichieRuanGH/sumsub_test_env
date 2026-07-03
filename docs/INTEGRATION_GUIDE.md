# 集成使用说明书

**项目**：Fireblocks × Sumsub Travel Rule 合规集成平台  
**版本**：v1.0  
**适用对象**：后端开发工程师、DevOps、合规技术集成人员  
**最后更新**：2026-07-03

---

## 目录

1. [快速启动](#1-快速启动)
2. [环境变量配置](#2-环境变量配置)
3. [核心模块说明](#3-核心模块说明)
4. [API 接口使用指南](#4-api-接口使用指南)
5. [前端页面使用指南](#5-前端页面使用指南)
6. [Webhook 集成说明](#6-webhook-集成说明)
7. [测试与调试](#7-测试与调试)
8. [正式环境集成 Checklist](#8-正式环境集成-checklist)

---

## 1. 快速启动

### 1.1 前置条件

- Docker & Docker Compose（推荐 Docker Desktop）
- Node.js 20+（本地开发）
- Sumsub 账号（Sandbox App Token + Secret Key）
- Fireblocks 账号（API Key + RSA 私钥，可选但推荐）
- Mailtrap 账号（邮件沙盒测试，免费）

### 1.2 配置 .env

将 `.env` 文件中的必填项替换为自己的凭证：

```bash
# 必填：Sumsub Sandbox 凭证
SUMSUB_APP_TOKEN=sbx:your_app_token
SUMSUB_SECRET_KEY=your_secret_key

# 必填：应用公网地址（开发用 ngrok 自动生成，生产用真实域名）
APP_BASE_URL=https://your-ngrok-domain.ngrok-free.dev

# 必填：Sumsub Webhook 验证密钥（在 Sumsub 控制台 Webhooks 页面设置）
WEBHOOK_SECRET=your_webhook_secret

# 邮件通知（Mailtrap 沙盒）
MAILTRAP_HOST=sandbox.smtp.mailtrap.io
MAILTRAP_PORT=2525
MAILTRAP_USER=your_mailtrap_user
MAILTRAP_PASS=your_mailtrap_pass
DEFAULT_NOTIFY_EMAIL=your_email@example.com

# Fireblocks（可选，用于查询 Vault 钱包地址）
FIREBLOCKS_API_KEY=your_fireblocks_api_key
```

### 1.3 Docker Compose 启动

```bash
# 启动全部服务（app + postgres + redis + ngrok）
docker compose up -d

# 查看日志
docker compose logs -f app

# 验证服务启动
curl http://localhost:3000/health
```

**期望输出**：
```json
{
  "status": "ok",
  "timestamp": "2026-07-03T...",
  "config": {
    "apiUrl": "https://api.sumsub.com",
    "tokenConfigured": true,
    "secretConfigured": true
  }
}
```

### 1.4 本地开发启动（不含 Docker）

```bash
npm install
npm run dev      # 使用 nodemon 热重载
# 或
npm start        # 生产模式
```

### 1.5 获取 ngrok 公网地址

```bash
# 查看 ngrok 管理界面（Tunnels 列表）
open http://localhost:4040

# 或通过 API 获取
curl http://localhost:3000/api/ngrok-url
```

将返回的 `https://xxxx.ngrok-free.dev` 填入：
1. `.env` 中的 `APP_BASE_URL`
2. Sumsub 控制台的 Webhook URL（见第 6 节）
3. Fireblocks 控制台的 Webhook URL（见第 6 节）

---

## 2. 环境变量配置

### 2.1 完整变量表

| 变量名 | 必填 | 默认值 | 说明 |
|--------|------|--------|------|
| `SUMSUB_APP_TOKEN` | 是 | — | Sumsub Sandbox App Token（`sbx:` 前缀） |
| `SUMSUB_SECRET_KEY` | 是 | — | Sumsub Sandbox Secret Key |
| `SUMSUB_API_URL` | 否 | `https://api.sumsub.com` | Sumsub API 基础地址 |
| `SUMSUB_APP_TOKEN_PRODUCTION` | 否 | — | 生产环境 App Token（启用生产模式必填） |
| `SUMSUB_SECRET_KEY_PRODUCTION` | 否 | — | 生产环境 Secret Key |
| `APP_BASE_URL` | 是 | `http://localhost:3000` | 应用公网地址，用于生成邮件中的 SDK 链接 |
| `PORT` | 否 | `3000` | HTTP 监听端口 |
| `WEBHOOK_SECRET` | 是 | — | Sumsub Webhook HMAC-SHA256 验证密钥 |
| `TR_LEVEL_NAME` | 否 | `travel-rule-sdk` | Travel Rule SDK Flow 名称 |
| `TR_LEVEL_NAMES` | 否 | 同上 | 多个 Level 用逗号分隔（前端下拉） |
| `TR_SDK_TTL_SECS` | 否 | `3600` | SDK Token 有效期（秒） |
| `FIREBLOCKS_API_KEY` | 否 | — | Fireblocks REST API Key |
| `FIREBLOCKS_PUBLIC_KEY` | 否 | 内置沙盒公钥 | 生产环境 Webhook RSA 公钥（PEM 格式） |
| `MAILTRAP_HOST` | 否 | `sandbox.smtp.mailtrap.io` | SMTP 服务器 |
| `MAILTRAP_PORT` | 否 | `2525` | SMTP 端口 |
| `MAILTRAP_USER` | 否 | — | SMTP 用户名 |
| `MAILTRAP_PASS` | 否 | — | SMTP 密码 |
| `EMAIL_FROM_NAME` | 否 | `Travel Rule System` | 发件人名称 |
| `EMAIL_FROM_ADDRESS` | 否 | `noreply@example.com` | 发件人邮箱 |
| `DEFAULT_NOTIFY_EMAIL` | 否 | — | 无用户邮箱时的默认通知收件人 |
| `DATABASE_URL` | 否 | — | PostgreSQL 连接串（预留） |
| `REDIS_URL` | 否 | `redis://redis:6379` | Redis 连接串（预留） |
| `NGROK_AUTHTOKEN` | 否 | — | ngrok 认证 Token（开发环境） |
| `LOG_LEVEL` | 否 | `debug` | 日志级别 |
| `NODE_ENV` | 否 | `development` | 运行环境 |

### 2.2 Fireblocks 私钥配置

Fireblocks REST API 使用 RS256 JWT 鉴权，私钥文件必须放置于：

```
auth/fireblocks_secret.key    ← PEM 格式 RSA 私钥
```

从 Fireblocks Console → Settings → API Keys 下载私钥文件后重命名放入此路径，Docker 已通过 `volumes` 挂载此目录。

---

## 3. 核心模块说明

### 3.1 config.js — 配置中心

**文件路径**：[src/config.js](../src/config.js)

所有环境变量在此统一解析，其他模块通过 `require('./config')` 访问，禁止在其他文件直接读 `process.env`。

**关键结构**：
```javascript
config.sumsub.environments.sandbox    // Sandbox 凭证
config.sumsub.environments.production // 生产凭证
config.fireblocks.publicKey           // Webhook 验签公钥
config.fireblocks.apiKey              // REST API Key
config.mail.*                         // 邮件配置
config.app.baseUrl                    // 应用公网地址
```

**多环境切换机制**：所有 API 调用接受可选的 `env` 参数（`'sandbox'` | `'production'`），`config.sumsub.defaultEnv` 作为默认值。

### 3.2 tr.js — Travel Rule 核心模块

**文件路径**：[src/tr.js](../src/tr.js)

这是整个系统最核心的业务模块，承担两个职责：

**职责 A：Express 路由（`/api/tr/*`）**

通过 `module.exports = router` 挂载到 Express。

**职责 B：服务函数（供 fireblocks.js 调用）**

通过 `module.exports.service` 导出，是模块间通信的核心接口：

```javascript
const trService = require('./tr').service;

trService.findExistingCase(walletAddress, env)   // 查找已有 KYT case
trService.getApplicant(applicantId, env)          // 获取 Applicant 详情
trService.getOrCreateApplicant(userId, options)   // 查找或创建 Applicant
trService.submitTravelRuleDirect(applicantId, txnInfo, env)  // 分支1：直接提交 TR
trService.initWebSDKToken(userId, txnInfo, env)   // 分支2：生成 WebSDK Token
```

**Sumsub API 签名机制**：

每次 API 调用自动生成 HMAC-SHA256 签名头：

```
X-App-Token:      <appToken>
X-App-Access-Ts:  <unix_timestamp>
X-App-Access-Sig: HMAC-SHA256(secretKey, ts + METHOD + path + bodyStr)
```

签名逻辑在 `sign()` 函数中实现（[src/tr.js:32-43](../src/tr.js)），调用方无需关心。

### 3.3 fireblocks.js — Fireblocks Webhook 处理器

**文件路径**：[src/fireblocks.js](../src/fireblocks.js)

**核心函数调用链**：

```
POST /api/fireblocks/webhook
  ↓
verifyFireblocksSignature()     ← RSA-SHA512 验签
  ↓
parseWebhookPayload()           ← 兼容新/旧事件格式
  ↓
handleTransactionCreated()      ← 主业务逻辑
  ↓
extractTxnInfo()                ← 提取标准化交易信息
  ↓
if direction==='in':
    sendTREmail(sdkToken=null)  ← 入金：发通知邮件
else:
    trService.findExistingCase()
      ├── found=true → submitTravelRuleDirect()    ← 分支1
      └── found=false → getOrCreateApplicant()
                           ↓
                        initWebSDKToken()           ← 分支2
                           ↓
                        sendTREmail(token)          ← 发 SDK 链接邮件
```

**Fireblocks Webhook 签名验证**（[src/fireblocks.js:297-307](../src/fireblocks.js)）：

```javascript
// 使用 RSA 公钥验证 fireblocks-signature 请求头（Base64 编码）
crypto.createVerify('RSA-SHA512')
  .update(rawBodyString)
  .verify(publicKey, signature, 'base64')
```

生产环境务必将 `FIREBLOCKS_PUBLIC_KEY` 设置为生产公钥（沙盒和生产使用不同公钥）。

### 3.4 fireblocks-client.js — Fireblocks REST API 客户端

**文件路径**：[src/fireblocks-client.js](../src/fireblocks-client.js)

仅在 `FIREBLOCKS_API_KEY` 和私钥文件均已配置时启用（通过 `isConfigured()` 检查）。

主要功能：查询 Vault 账户的链上钱包地址，当 Webhook 中 `sourceAddress` / `destinationAddress` 为空时作为补充。

**JWT 鉴权格式**：

```
Header: X-API-Key: <apiKey>
Header: Authorization: Bearer <jwt>

JWT payload:
{
  "uri": "/v1/vault/accounts/...",
  "nonce": "<uuid>",
  "iat": <now>,
  "exp": <now+30>,
  "sub": "<apiKey>",
  "bodyHash": "<sha256(body)>"
}
```

JWT 使用 `auth/fireblocks_secret.key` 中的 RSA 私钥以 RS256 算法签名，TTL 30 秒。

### 3.5 index.js — 应用入口

**文件路径**：[src/index.js](../src/index.js)

负责 Express 应用初始化、中间件配置、路由挂载和旧版 KYC 接口。

**中间件说明**：

```javascript
// Webhook 端点需要原始 raw body 才能验签，其余用 JSON 解析
app.use((req, res, next) => {
  if (req.path.startsWith('/api/tr/webhook') 
   || req.path.startsWith('/api/fireblocks/webhook')) return next();
  express.json()(req, res, next);
});
```

注意：如果新增需要 Webhook 验签的端点，必须在此处加入路径判断。

---

## 4. API 接口使用指南

### 4.1 生成 Travel Rule SDK Token（出金）

**用途**：手动为某个用户生成 TR 确认链接，通常由后台管理系统调用。

```bash
POST /api/tr/init/out
Content-Type: application/json

{
  "userId": "user_001",                         # 必填，用于创建/查找 Applicant
  "applicantWalletAddress": "0xFromWallet",     # 必填，发送方钱包
  "counterpartyWalletAddress": "0xToWallet",   # 必填，接收方钱包
  "amount": 1.5,                                # 必填，交易金额
  "currencyCode": "ETH",                        # 必填，币种
  "txnId": "optional_tx_hash",                 # 可选，链上交易哈希
  "email": "user@example.com",                 # 可选，发送邮件给此地址
  "name": "张三",                               # 可选，邮件称呼
  "env": "sandbox",                             # 可选，默认 sandbox
  "levelName": "travel-rule-sdk"               # 可选，TR Level 名称
}
```

**成功响应**：
```json
{
  "success": true,
  "data": {
    "token": "eyJ...",        // WebSDK Token，传入前端 SDK
    "_emailSent": true,       // 是否发送了邮件
    "_sdkUrl": "https://..."  // 完整 SDK 链接
  }
}
```

### 4.2 查询 KYT 交易列表

```bash
GET /api/tr/txns?limit=10&offset=0&direction=out&env=sandbox
```

**参数说明**：
- `limit`：每页数量（默认 10）
- `direction`：`in` / `out`（可选，不填返回所有）
- `wallet`：按发送方钱包地址过滤

### 4.3 通用 API 代理（调试用）

```bash
POST /api/tr/proxy
Content-Type: application/json

{
  "method": "GET",
  "path": "/resources/kyt/txns/list?limit=5",
  "env": "sandbox"
}
```

代理会自动为请求添加 Sumsub 签名头，前端无需处理鉴权逻辑。支持 GET / POST / DELETE / PATCH。

### 4.4 重发 TR 邮件

```bash
POST /api/fireblocks/resend-email
Content-Type: application/json

{
  "index": 0,                     # fbWebhookStore 中的事件索引（0=最新）
  "email": "other@example.com"   # 可选，覆盖原收件人
}
```

系统会为出金事件重新生成 WebSDK Token 并发送新邮件。

### 4.5 模拟出金测试

```bash
POST /api/fireblocks/test/outbound
Content-Type: application/json

{
  "fromWallet": "0xSenderAddress",
  "toWallet": "0xReceiverAddress",
  "amount": "1.5",
  "asset": "ETH",
  "email": "user@example.com",
  "name": "测试用户",
  "env": "sandbox"
}
```

此接口触发与真实 Webhook 完全相同的业务逻辑，但跳过签名验证。

---

## 5. 前端页面使用指南

### 5.1 Travel Rule 确认页面 `/travel-rule.html`

**用途**：终端用户完成 Travel Rule 信息确认的页面，通常通过邮件链接访问。

**URL 参数**：

| 参数 | 说明 | 必填 |
|------|------|------|
| `token` | Sumsub WebSDK Token | 是 |
| `direction` | `out`（出金）/ `in`（入金） | 否 |
| `userId` | 用户 ID | 否 |
| `amount` | 交易金额（显示用） | 否 |
| `currency` | 币种（显示用） | 否 |
| `fromWallet` | 发送方钱包（显示用） | 否 |
| `toWallet` | 接收方钱包（显示用） | 否 |
| `txnId` | 交易 ID（显示用） | 否 |

**示例链接**：
```
https://your-app.com/travel-rule.html?token=eyJ...&direction=out&amount=1.5&currency=ETH
```

**功能标签页**：
- **SDK 验证**：加载 Sumsub WebSDK，用户完成 TR 信息填写
- **出金 SDK**：手动生成出金 SDK Token（开发测试用）
- **入金 SDK**：手动生成入金 SDK Token
- **交易记录**：查询 KYT 历史交易
- **Webhook 日志**：实时查看 Sumsub 推送的事件

### 5.2 API 测试器 `/api-tester.html`

提供所有后端 API 的可视化调用界面，适合开发调试：

- 左侧 API 列表（按分组展示，支持搜索）
- 右侧请求表单（自动填充示例参数）
- 响应结果高亮显示
- 支持 Sandbox / Production 环境切换

### 5.3 测试用例页面 `/test-cases.html`

预置了完整的集成测试场景，包括：
- 出金流程（分支1 / 分支2）
- 入金通知
- WebSDK Token 生成
- Webhook 接收验证

每个测试用例可独立执行，自动比对期望结果。

---

## 6. Webhook 集成说明

### 6.1 Sumsub Webhook 配置

1. 登录 [Sumsub 控制台](https://cockpit.sumsub.com) → Settings → Webhooks
2. 添加 Webhook URL：`https://your-app.com/api/tr/webhook`
3. 复制 Sumsub 生成的 Webhook Secret，填入 `.env` 的 `WEBHOOK_SECRET`
4. 选择需要订阅的事件类型（至少勾选 Travel Rule 相关事件）

**签名验证**：Sumsub 在每个 Webhook 请求的 `x-payload-digest` 头中携带 HMAC-SHA256 签名：

```
HMAC-SHA256(WEBHOOK_SECRET, rawBody) → hex string
```

系统会自动验证，不一致时返回 HTTP 403。

### 6.2 Fireblocks Webhook 配置

1. 登录 [Fireblocks Console](https://console.fireblocks.io) → Settings → Webhooks
2. 添加 Webhook URL：`https://your-app.com/api/fireblocks/webhook`
3. 选择事件类型：`TRANSACTION_CREATED`

**签名验证**：Fireblocks 使用 RSA-SHA512 非对称签名，通过 `fireblocks-signature` 请求头传递 Base64 编码的签名。

**生产环境公钥获取**：
- 沙盒公钥：已内置在 `src/config.js` 中（`FIREBLOCKS_SANDBOX_PUBLIC_KEY`）
- 生产公钥：从 Fireblocks Console 下载，通过 `FIREBLOCKS_PUBLIC_KEY` 环境变量配置（PEM 格式）

**重要**：Webhook 处理器在返回 HTTP 200 **之后**才执行业务逻辑，防止处理超时导致 Fireblocks 重发。

### 6.3 用户邮箱提取规则

Fireblocks Webhook 本身不携带用户邮箱，系统按以下优先级提取：

```
data.customerRefId     → 若含 '@' 则作为邮箱
data.source.customerRefId → 同上
↓（以上均无时）
DEFAULT_NOTIFY_EMAIL   → .env 中配置的默认通知邮箱
```

**实际集成建议**：在 Fireblocks 创建交易时，将用户邮箱设置为交易的 `customerRefId` 字段，系统会自动提取并发送邮件给该用户。

---

## 7. 测试与调试

### 7.1 CLI 测试脚本

```bash
# 测试完整出金流程（分支2：新钱包）
npm run test:mock

# 测试出金流程并发送邮件
npm run test:mock:email

# 测试分支1（查找已有 KYT 记录的钱包，直接提交 TR）
npm run test:mock:branch1

# 自定义参数
node scripts/test-mock-tr.js \
  --email=you@example.com \
  --amount=5 \
  --asset=BTC \
  --name="测试用户"
```

### 7.2 验证 Sumsub 连接

```bash
# 健康检查（确认凭证已配置）
curl http://localhost:3000/health

# 查询 KYT 交易列表（验证 API 连通性）
curl "http://localhost:3000/api/tr/txns?limit=5"

# 查看元数据（确认环境配置）
curl http://localhost:3000/api/tr/meta
```

### 7.3 查看 Webhook 事件历史

```bash
# 查看最近 Fireblocks Webhook 事件
curl http://localhost:3000/api/fireblocks/webhook/recent

# 查看最近 Sumsub Webhook 事件
curl http://localhost:3000/api/tr/webhook/recent
```

### 7.4 手动触发测试场景

**场景：出金 → 新钱包 → 发送邮件（分支2）**

```bash
curl -X POST http://localhost:3000/api/fireblocks/test/outbound \
  -H "Content-Type: application/json" \
  -d '{
    "fromWallet": "0xNewSenderWallet_001",
    "toWallet": "0xReceiverWallet",
    "amount": "1.5",
    "asset": "ETH",
    "email": "test@example.com",
    "name": "测试用户"
  }'
```

**期望响应**：
```json
{
  "success": true,
  "result": {
    "action": "websdk_created",
    "applicantId": "6...",
    "emailSent": true,
    "emailTo": "test@example.com"
  },
  "redirectUrl": "https://your-app.com/travel-rule.html?..."
}
```

**场景：入金 → 发通知邮件**

```bash
curl -X POST http://localhost:3000/api/fireblocks/test/inbound \
  -H "Content-Type: application/json" \
  -d '{
    "fromWallet": "0xExternalSender",
    "toWallet": "0xOurVault",
    "amount": "2.0",
    "asset": "USDC",
    "email": "test@example.com"
  }'
```

### 7.5 常见问题排查

**问题：Sumsub API 返回 401**
- 检查 `.env` 中 `SUMSUB_APP_TOKEN` 和 `SUMSUB_SECRET_KEY` 是否正确
- 确认使用的是沙盒 Token（`sbx:` 前缀）而非生产 Token

**问题：邮件未收到**
- 检查 `MAILTRAP_USER` / `MAILTRAP_PASS` 是否正确
- 沙盒邮件发送到 Mailtrap 收件箱（非真实邮箱），登录 [mailtrap.io](https://mailtrap.io) 查看
- 确认 `DEFAULT_NOTIFY_EMAIL` 已配置（Webhook 测试中未传 `email` 参数时使用）

**问题：ngrok URL 与 `.env` 中 `APP_BASE_URL` 不一致**
- ngrok 每次重启会生成新 URL，需更新 `.env` 中的 `APP_BASE_URL`
- 使用 ngrok 付费版可固定域名，免去每次更新的麻烦

**问题：Fireblocks Webhook 签名验证失败**
- 沙盒事件用沙盒公钥（已内置）
- 生产事件必须配置 `FIREBLOCKS_PUBLIC_KEY` 为生产公钥
- 确认 Webhook 端点收到的是 raw body（Express 中已为此端点单独配置）

---

## 8. 正式环境集成 Checklist

完成以下所有步骤后，系统可在生产环境运行。

### 8.1 Sumsub 配置

- [ ] 在 Sumsub 生产控制台创建 App，获取生产 `APP_TOKEN` 和 `SECRET_KEY`
- [ ] 设置 `SUMSUB_APP_TOKEN_PRODUCTION` 和 `SUMSUB_SECRET_KEY_PRODUCTION`
- [ ] 在 Sumsub 生产控制台配置 Webhook URL：`https://prod-domain.com/api/tr/webhook`
- [ ] 复制生产 Webhook Secret，设置 `WEBHOOK_SECRET`
- [ ] 确认生产 Travel Rule Level 名称，设置 `TR_LEVEL_NAME`
- [ ] 根据业务需求调整 `TR_SDK_TTL_SECS`（默认 1 小时）

### 8.2 Fireblocks 配置

- [ ] 获取生产环境 Fireblocks API Key，设置 `FIREBLOCKS_API_KEY`
- [ ] 下载生产环境 RSA 私钥，放置于 `auth/fireblocks_secret.key`
- [ ] 获取生产环境 Webhook 公钥（PEM 格式），设置 `FIREBLOCKS_PUBLIC_KEY`
- [ ] 在 Fireblocks Console 配置 Webhook URL：`https://prod-domain.com/api/fireblocks/webhook`
- [ ] 订阅 `TRANSACTION_CREATED` 事件类型

### 8.3 邮件服务

- [ ] 将 Mailtrap 替换为生产 SMTP（SendGrid / AWS SES / Postmark 等）
- [ ] 更新 `MAILTRAP_HOST` / `MAILTRAP_PORT` / `MAILTRAP_USER` / `MAILTRAP_PASS`
- [ ] 配置发件人信息 `EMAIL_FROM_NAME` / `EMAIL_FROM_ADDRESS`
- [ ] 验证发件域名 SPF / DKIM 记录，确保邮件不进垃圾箱
- [ ] 设置 `DEFAULT_NOTIFY_EMAIL` 为合规团队邮箱

### 8.4 应用部署

- [ ] 设置 `APP_BASE_URL` 为生产域名（`https://prod-domain.com`）
- [ ] 配置 HTTPS（TLS 证书），Sumsub SDK 要求 HTTPS 环境
- [ ] 移除 `ngrok` 服务（从 docker-compose.yml 中删除 ngrok 部分）
- [ ] 设置 `NODE_ENV=production` 和 `LOG_LEVEL=info`
- [ ] 配置容器重启策略（`restart: always`）

### 8.5 数据持久化（可选但推荐）

- [ ] 完成 PostgreSQL 集成，将 Webhook 事件写入数据库（替代内存缓存）
- [ ] 配置数据库备份策略
- [ ] 接入 Redis 持久化（AOF 模式），防止重启丢失缓存数据

### 8.6 监控与告警

- [ ] 配置 `/health` 端点的外部健康检查（每 30 秒）
- [ ] 监控 Webhook 签名验证失败率（出现时发告警）
- [ ] 监控邮件发送失败率
- [ ] 设置 Sumsub TR 状态变更告警（通过 Sumsub Webhook）

### 8.7 安全加固

- [ ] 生产环境关闭或限制访问测试接口 `/api/fireblocks/test/*`
- [ ] 确认 `.env` 文件不在 Git 仓库中（已在 `.gitignore`）
- [ ] 定期轮换 API Key 和 Webhook Secret
- [ ] 限制 Docker 容器网络，只暴露必要端口

---

## 附录：系统文件结构

```
sumsub_test_env/
├── src/
│   ├── index.js            # 应用入口，Express 服务器
│   ├── config.js           # 配置中心（所有环境变量解析）
│   ├── tr.js               # Travel Rule 模块（路由 + 服务函数）
│   ├── fireblocks.js       # Fireblocks Webhook 处理器
│   └── fireblocks-client.js # Fireblocks REST API 客户端（JWT 鉴权）
├── public/
│   ├── travel-rule.html    # 用户 Travel Rule 确认页面（含 Sumsub WebSDK）
│   ├── api-tester.html     # 开发者 API 测试工具
│   ├── test-cases.html     # 集成测试用例页面
│   └── index.html          # 主控制台页面
├── scripts/
│   └── test-mock-tr.js     # CLI 测试脚本
├── docker/
│   └── init.sql            # PostgreSQL 初始化 SQL
├── auth/
│   └── fireblocks_secret.key  # Fireblocks RSA 私钥（不入 Git）
├── react-app/              # React 前端应用（独立 Vite 项目）
├── docs/
│   ├── PRD.md              # 产品需求文档
│   └── INTEGRATION_GUIDE.md  # 本文档
├── .env                    # 环境变量（不入 Git）
├── docker-compose.yml      # Docker 服务编排
├── Dockerfile              # Node.js 应用镜像
└── package.json            # NPM 依赖与脚本
```

---

*文档结束 — 如遇问题请联系开发团队或查阅 Sumsub / Fireblocks 官方文档*
