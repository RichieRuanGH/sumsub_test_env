# 集成使用说明书

**项目**：Fireblocks × Sumsub Travel Rule 合规集成平台
**版本**：v2.0
**适用对象**：后端开发工程师、DevOps、合规技术集成人员
**最后更新**：2026-07-06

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
- Fireblocks 账号（API Key + RSA 私钥，**冻结/解冻功能必需**）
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

# Fireblocks（查询 Vault 钱包地址 + 冻结/解冻交易必需）
FIREBLOCKS_API_KEY=your_fireblocks_api_key

# Applicant KYC/KYB Level（可选，不填使用下方默认值）
KYC_LEVEL_INDIVIDUAL=Level 1 (v4): MS_ 2.07.26
KYC_LEVEL_COMPANY=basic-kyb-level v2_MS 1.06.26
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
  "timestamp": "2026-07-06T...",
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

**每次修改代码后需要 `docker compose restart app` 才能生效**（Node.js `require()` 在进程启动时缓存模块，热更新仅对 `npm run dev` 的 nodemon 模式有效）。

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
| **`KYC_LEVEL_INDIVIDUAL`** | 否 | `Level 1 (v4): MS_ 2.07.26` | 个人客户 Applicant 创建时使用的 KYC Level |
| **`KYC_LEVEL_COMPANY`** | 否 | `basic-kyb-level v2_MS 1.06.26` | 企业客户 Applicant 创建时使用的 KYB Level |
| `FIREBLOCKS_API_KEY` | 否 | — | Fireblocks REST API Key（钱包地址查询 + 冻结/解冻均需要） |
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

从 Fireblocks Console → Settings → API Keys 下载私钥文件后重命名放入此路径，Docker 已通过 `volumes` 挂载此目录。**该私钥同时用于钱包地址查询、冻结交易、解冻交易三类调用**。

---

## 3. 核心模块说明

### 3.1 config.js — 配置中心

**文件路径**：[src/config.js](../src/config.js)

所有环境变量在此统一解析，其他模块通过 `require('./config')` 访问，禁止在其他文件直接读 `process.env`。

**关键结构**：
```javascript
config.sumsub.environments.sandbox    // Sandbox 凭证
config.sumsub.environments.production // 生产凭证
config.sumsub.kycLevelIndividual      // 个人 KYC Level
config.sumsub.kycLevelCompany         // 企业 KYB Level
config.fireblocks.publicKey           // Webhook 验签公钥
config.fireblocks.apiKey              // REST API Key（钱包查询/冻结/解冻共用）
config.mail.*                         // 邮件配置
config.app.baseUrl                    // 应用公网地址
```

**多环境切换机制**：所有 API 调用接受可选的 `env` 参数（`'sandbox'` | `'production'`），`config.sumsub.defaultEnv` 作为默认值。

### 3.2 tr.js — Travel Rule 核心模块

**文件路径**：[src/tr.js](../src/tr.js)

这是整个系统最核心的业务模块，承担三个职责：

**职责 A：Express 路由（`/api/tr/*`）**

通过 `module.exports = router` 挂载到 Express。

**职责 B：服务函数（供 fireblocks.js 调用）**

通过 `module.exports.service` 导出，是模块间通信的核心接口：

```javascript
const trService = require('./tr').service;

// 出金相关
trService.findExistingCase(walletAddress, env)        // 查找已有 KYT case（出金分支1）
trService.getApplicant(applicantId, env)              // 获取 Applicant 详情
trService.getOrCreateApplicant(userId, options)        // 查找或创建 Applicant（按 type 自动选 KYC/KYB Level）
trService.submitTravelRuleDirect(applicantId, txnInfo, env)  // 分支1：直接提交 TR
trService.initWebSDKToken(userId, txnInfo, env)        // 分支2：生成出金 WebSDK Token

// 入金 After Deposit 相关
trService.findInboundTxn(paymentTxnId, beneficiaryWallet, env)  // 查重：是否已有入金 TR 记录
trService.createInboundTravelRule(txnInfo, env)        // 直接 API 创建入金 TR（需 Dashboard 规则包）
trService.initInboundWebSDK(txnInfo, env)              // WebSDK 降级方案（direction=in）
```

**职责 C：Sumsub Webhook 处理 + 冻结/解冻联动**

```javascript
router.post('/webhook', ...)   // 接收 Sumsub Webhook
handleTrStatusChange(payload)  // applicantKytTxnApproved → 解冻；applicantKytTxnRejected → 保持冻结
```

**Applicant KYC/KYB Level 自动匹配逻辑**（[src/tr.js](../src/tr.js) `getOrCreateApplicant`）：

```javascript
// options.levelName 未显式指定时，按客户类型自动选择：
const defaultKycLevel = type === 'company' ? kycLevelCompany : kycLevelIndividual;
```

该逻辑与 Travel Rule SDK 使用的 `trLevelName` 完全独立，二者互不覆盖。

**签名参数严格编码**（`strictEncode()`）：

`encodeURIComponent` 不会转义 `( ) ! * '` 这几个字符，但 Sumsub 服务端在校验签名时会将其按百分号编码规范化，导致本地计算的 HMAC 与服务端重建的请求路径不一致（`401 app-token-signature-mismatch`）。`tr.js` 中实现的 `strictEncode()` 对这几个字符做了额外转义，目前应用于 Applicant 创建时的 `levelName` 查询参数（KYC Level 名称本身含括号，如 `Level 1 (v4): MS_ 2.07.26`）。

**Sumsub API 签名机制**：

每次 API 调用自动生成 HMAC-SHA256 签名头：

```
X-App-Token:      <appToken>
X-App-Access-Ts:  <unix_timestamp>
X-App-Access-Sig: HMAC-SHA256(secretKey, ts + METHOD + path + bodyStr)
```

签名逻辑在 `sign()` 函数中实现，调用方无需关心。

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
extractTxnInfo()                ← 提取标准化交易信息，按 source.type/destination.type 判断方向
  ↓
（测试专用）amount===0.014 且非入金 → 交换收发钱包，强制按入金处理
  ↓
if direction==='in':
    步骤1 trService.findInboundTxn()                  ← 查重
      ├── found=true  → 跳过创建，trStatus='existing'
      └── found=false → 步骤2a trService.createInboundTravelRule()（直接 API）
                           ├── 成功 → trStatus='created'
                           └── 404 → 步骤2b getOrCreateApplicant() + initInboundWebSDK()
                                        → trStatus='sdk_created'
    步骤3（仅当 trStatus 为 created/sdk_created）：
        fbClient.freezeTransaction(txnInfo.txnId)      ← 冻结该笔入金交易
        freezeStore.set(trTxnId, entry)
        freezeStore.set('app:'+applicantId, entry)
    步骤4 sendTREmail(sdkToken)                        ← 发送通知邮件
else:
    trService.findExistingCase()
      ├── found=true → submitTravelRuleDirect()        ← 分支1
      └── found=false → getOrCreateApplicant()
                           ↓
                        initWebSDKToken()               ← 分支2
                           ↓
                        sendTREmail(token)              ← 发 SDK 链接邮件
```

**Fireblocks Webhook 签名验证**：

```javascript
// 使用 RSA 公钥验证 fireblocks-signature 请求头（Base64 编码）
crypto.createVerify('RSA-SHA512')
  .update(rawBodyString)
  .verify(publicKey, signature, 'base64')
```

生产环境务必将 `FIREBLOCKS_PUBLIC_KEY` 设置为生产公钥（沙盒和生产使用不同公钥）。

**方向判断依据**（对照 Fireblocks 官方文档）：

| `source.type` | `destination.type` | 判断结果 |
|----------------|---------------------|---------|
| `VAULT_ACCOUNT` / `INTERNAL_WALLET` | 任意 | 出金（out） |
| `UNKNOWN` / `ONE_TIME_ADDRESS` / `EXTERNAL_WALLET` 等外部类型 | `VAULT_ACCOUNT` / `INTERNAL_WALLET` | 入金（in） |

### 3.4 txn-freeze-store.js — 冻结状态映射（新增模块）

**文件路径**：[src/txn-freeze-store.js](../src/txn-freeze-store.js)

进程内存 `Map`，用于在"入金交易被冻结"和"Sumsub 后续推送 TR 状态"两个异步事件之间传递状态，避免 `fireblocks.js` 与 `tr.js` 之间产生循环依赖（`tr.js` 通过懒加载 `require('./fireblocks')` 引用 `fireblocks.js` 的 `fbWebhookStore`，仅在 `syncFbStore()` 函数内部执行，避免模块加载时的循环引用报错）。

**双 key 策略**：

```javascript
// key 1: Sumsub Travel Rule 交易 ID（直接 API 场景已知）
freezeStore.set(trTxnId, entry);

// key 2: 'app:' + applicantId（WebSDK 场景下 TR txnId 尚未生成，用 applicantId 兜底）
freezeStore.set(`app:${applicantId}`, entry);

// 两个 key 指向同一个 entry 对象，任一 key 更新后另一 key 读到的也是最新状态
```

**已知限制**：该 Map 完全在内存中，服务重启即清空。如需在重启后恢复某笔交易的冻结映射，可调用 `POST /api/fireblocks/freeze/register`（见第 4.6 节）手动重新注册。生产环境上线前必须将其改造为持久化存储（SQLite / PostgreSQL / Redis），详见第 8 节 Checklist。

### 3.5 fireblocks-client.js — Fireblocks REST API 客户端

**文件路径**：[src/fireblocks-client.js](../src/fireblocks-client.js)

仅在 `FIREBLOCKS_API_KEY` 和私钥文件均已配置时启用（通过 `isConfigured()` 检查）。

**主要功能**：

| 函数 | 端点 | 用途 |
|------|------|------|
| `getVaultAddress(vaultAccountId, assetId)` | `GET /v1/vault/accounts/{id}/{assetId}/addresses` | 查询 Vault 链上钱包地址（当 Webhook 中地址字段为空时补充） |
| `freezeTransaction(txId)` | `POST /v1/transactions/{txId}/freeze` | 冻结交易（**仅支持入金交易**，对出金调用返回 HTTP 400 `code:1434`） |
| `unfreezeTransaction(txId)` | `POST /v1/transactions/{txId}/unfreeze` | 解冻交易 |

**JWT 鉴权格式**：

```
Header: X-API-Key: <apiKey>
Header: Authorization: Bearer <jwt>

JWT payload:
{
  "uri": "/v1/transactions/{txId}/freeze",
  "nonce": "<uuid>",
  "iat": <now>,
  "exp": <now+30>,
  "sub": "<apiKey>",
  "bodyHash": "<sha256(body)>"
}
```

JWT 使用 `auth/fireblocks_secret.key` 中的 RSA 私钥以 RS256 算法签名，TTL 30 秒。

### 3.6 index.js — 应用入口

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

### 4.1 检查/创建 Applicant + 获取 KYC/KYB WebSDK Token（新增）

**用途**：在发起 Travel Rule 流程前，先确保客户的 KYC/KYB Applicant 已按正确的类型和 Level 创建。这是出金流程 Step 0，也可独立使用。

```bash
POST /api/tr/kyc/access-token
Content-Type: application/json

{
  "userId": "user_001",                 # 必填，Sumsub externalUserId
  "applicantType": "individual",        # "individual" | "company"，默认 individual
  "applicantInfo": {                    # 可选，Applicant 基础信息
    "firstName": "Richie",
    "lastName": "Ruan",
    "country": "AUS"
  },
  "ttlInSecs": 3600,                    # 可选，Token 有效期
  "env": "sandbox"                      # 可选，默认 sandbox
}
```

**成功响应**：
```json
{
  "success": true,
  "data": {
    "created": true,               // 是否新创建（false=复用已有 Applicant）
    "applicantId": "6a4...",
    "levelName": "Level 1 (v4): MS_ 2.07.26",
    "token": "_act-sbx-...",       // KYC WebSDK Token
    "userId": "user_001"
  }
}
```

将 `applicantId` 记录下来，后续调用 `/api/tr/init/out` 时传入，强制复用同一条 Applicant（见 4.2 节）。

### 4.2 生成 Travel Rule SDK Token（出金）

**用途**：手动为某个用户生成 TR 确认链接，通常由后台管理系统调用。

```bash
POST /api/tr/init/out
Content-Type: application/json

{
  "userId": "user_001",                         # 必填，用于查找 Applicant
  "applicantId": "6a4...",                      # 可选，强制复用 Step 0 确认的 Applicant，不再按 userId 重新创建
  "applicantWalletAddress": "0xFromWallet",     # 必填，发送方钱包
  "counterpartyWalletAddress": "0xToWallet",   # 必填，接收方钱包
  "amount": 1.5,                                # 必填，交易金额
  "currencyCode": "ETH",                        # 必填，币种
  "cryptoChain": "ETH",                         # 部分 Level 必填，与 currencyCode 一致或指定实际链
  "txnId": "optional_tx_hash",                 # 可选，链上交易哈希
  "email": "user@example.com",                 # 可选，发送邮件给此地址
  "name": "张三",                               # 可选，邮件称呼
  "applicantType": "individual",               # 可选，Applicant 不存在时用于创建
  "applicantInfo": {},                          # 可选，同上
  "env": "sandbox",                             # 可选，默认 sandbox
  "levelName": "travel-rule-sdk"               # 可选，Travel Rule SDK Level 名称（与 KYC Level 独立）
}
```

**成功响应**：
```json
{
  "success": true,
  "data": {
    "token": "eyJ...",        // WebSDK Token，传入前端 SDK
    "_applicant": { "id": "6a4...", "created": false, "type": "individual" },
    "_emailSent": true,       // 是否发送了邮件
    "_sdkUrl": "https://..."  // 完整 SDK 链接
  }
}
```

> **重要**：若传入 `applicantId`，后端会直接调用 `getApplicant(applicantId)` 复用该记录，完全跳过按 `userId` 的查找/创建逻辑，确保与 Step 0（`/api/tr/kyc/access-token`）使用的是同一条 Applicant。

### 4.3 查询 KYT 交易列表

```bash
GET /api/tr/txns?limit=10&offset=0&direction=out&env=sandbox
```

**参数说明**：
- `limit`：每页数量（默认 10）
- `direction`：`in` / `out`（可选，不填返回所有）
- `wallet`：按发送方钱包地址过滤

### 4.4 通用 API 代理（调试用）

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

**注意**：如果 `path` 中的查询参数值含有 `( ) ! * '` 等字符（例如自定义 Level 名称），需自行严格编码（参考 3.2 节 `strictEncode()`），否则可能触发 `401 app-token-signature-mismatch`。

### 4.5 重发 TR/KYC 邮件

```bash
POST /api/fireblocks/resend-email
Content-Type: application/json

{
  "index": 0,                     # fbWebhookStore 中的事件索引（0=最新）
  "email": "other@example.com"   # 可选，覆盖原收件人
}
```

系统会根据事件方向自动选择重新生成 Token 的方式：出金调用 `initWebSDKToken`，入金调用 `initInboundWebSDK`。

### 4.6 恢复冻结记录（新增，服务重启后使用）

**用途**：`txn-freeze-store.js` 是纯内存 Map，服务重启（`docker compose restart app`）后所有冻结映射都会丢失。如果此时还有交易处于"已冻结、等待 Sumsub 后续 Webhook 解冻"的状态，需要手动把这笔映射重新注册回去，否则 Sumsub 推送的 `applicantKytTxnApproved` 将找不到对应的 `fbTxnId`，无法自动解冻。

```bash
POST /api/fireblocks/freeze/register
Content-Type: application/json

{
  "fbTxnId": "16ba20db-4f5b-4b75-89c1-a5d284e19c3b",   # 必填，Fireblocks 交易 ID
  "kytTxnId": "d162baeb-840b-404b-befa-b23842b22c7f",  # 可选，Sumsub Travel Rule 交易 ID
  "applicantId": "6a4769e8bbdde0a0cadf9a93"             # 可选，Sumsub Applicant ID
}
```

`kytTxnId` 和 `applicantId` 至少提供一个（建议都提供，双 key 存储更稳妥）。可通过 `GET /api/tr/txns` 或 Sumsub Dashboard 查到对应的 `kytTxnId`。

### 4.7 模拟出金/入金测试

```bash
POST /api/fireblocks/test/outbound
POST /api/fireblocks/test/inbound
```

参数与 4.1/4.2 节类似（`fromWallet` / `toWallet` / `amount` / `asset` / `email` / `name` / `env`），触发与真实 Webhook 完全相同的业务逻辑，但跳过签名验证。**入金测试会完整走一遍 After Deposit 流程（查重 → 提交 TR → 冻结 → 通知）**。

**测试用魔法金额**：任意方向的交易，若 `amount` 精确等于 `0.014`，系统会自动交换发送方/接收方钱包并强制按入金处理 —— 这样即使 Fireblocks 侧只方便发起一笔"出金"交易，也能验证完整的入金冻结流程，无需真实构造入金交易。

---

## 5. 前端页面使用指南

### 5.1 Travel Rule / KYC 页面 `/travel-rule.html`

**出金（Outbound）标签页结构**：

| 步骤 | 卡片标题 | 说明 |
|------|---------|------|
| Step 0 | 客户 Applicant 检查/创建（KYC） | 选择个人/企业类型 + 填写基础信息，点击"检查/创建 Applicant"调用 `POST /api/tr/kyc/access-token`；成功后可点"启动 KYC WebSDK"进行身份/尽职调查验证 |
| Step 1 | 填写出金交易参数 | 钱包地址、金额、币种、Travel Rule SDK Level 等 |
| Step 2 | 获取 SDK Token | 调用 `/api/tr/init/out`，**强制要求 Step 0 已成功且 userId 未变更**，否则弹窗提示先完成 Step 0 |
| Step 3 | 启动 WebSDK | 加载 Sumsub WebSDK 组件，用户完成 Travel Rule 信息填写 |
| Step 4 | 事件日志 | 实时显示每一步操作结果 |

**入金（Inbound）标签页**：手动生成入金 SDK Token（`beneficiaryTxnId` 需从出金方查询结果中获取）。

**查询交易 / Webhook / FB Webhook 标签页**：查询 KYT 交易记录、查看 Sumsub 和 Fireblocks 的 Webhook 事件日志（含冻结🔒/解冻🔓/TR拒绝⛔状态徽标）。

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

### 5.2 API 测试器 `/api-tester.html`

提供所有后端 API 的可视化调用界面，适合开发调试：

- 左侧 API 列表（按分组展示，支持搜索）
- 右侧请求表单（自动填充示例参数）
- 响应结果高亮显示
- 支持 Sandbox / Production 环境切换

### 5.3 测试用例页面 `/test-cases.html`

预置了完整的集成测试场景，包括：
- 出金流程（分支1 / 分支2，含个人/企业 Applicant 类型切换）
- 入金 After Deposit 流程
- WebSDK Token 生成
- Webhook 接收验证

每个测试用例可独立执行，自动比对期望结果。

---

## 6. Webhook 集成说明

### 6.1 Sumsub Webhook 配置

1. 登录 [Sumsub 控制台](https://cockpit.sumsub.com) → Settings → Webhooks
2. 添加 Webhook URL：`https://your-app.com/api/tr/webhook`
3. 复制 Sumsub 生成的 Webhook Secret，填入 `.env` 的 `WEBHOOK_SECRET`
4. 选择需要订阅的事件类型，**必须包含**：`applicantKytTxnApproved`、`applicantKytTxnRejected`、`applicantKytTxnAwaitingUser`（驱动冻结/解冻联动）

**签名验证**：Sumsub 在每个 Webhook 请求的 `x-payload-digest` 头中携带 HMAC-SHA256 签名：

```
HMAC-SHA256(WEBHOOK_SECRET, rawBody) → hex string
```

系统会自动验证，不一致时返回 HTTP 403。

**TR 状态变更 → 冻结/解冻联动**：

```
applicantKytTxnApproved  → freezeStore 查找对应交易 → fbClient.unfreezeTransaction() → 自动解冻
applicantKytTxnRejected  → 保持冻结，记录 trRejectedAt，需人工处理
applicantKytTxnAwaitingUser → 仅记录日志，交易保持冻结
```

**如果 Sumsub 未按预期推送 Webhook**：先检查 Dashboard 中该 App 的 Webhook 是否已启用（新建 App 默认可能未开启），事件历史里也可以手动点击某条事件的 "Resend" 重新触发一次，或本地直接模拟：

```bash
curl -X POST http://localhost:3000/api/tr/webhook \
  -H "Content-Type: application/json" \
  -d '{"type":"applicantKytTxnApproved","applicantId":"...","kytTxnId":"..."}'
```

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
data.customerRefId       → 若含 '@' 则作为邮箱
data.source.customerRefId → 同上
↓（以上均无时）
DEFAULT_NOTIFY_EMAIL     → .env 中配置的默认通知邮箱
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
# 查看最近 Fireblocks Webhook 事件（含冻结/解冻状态）
curl http://localhost:3000/api/fireblocks/webhook/recent

# 查看最近 Sumsub Webhook 事件
curl http://localhost:3000/api/tr/webhook/recent
```

### 7.4 完整入金冻结/解冻流程手动验证

```bash
# 1. 模拟一笔入金交易，触发 After Deposit 流程（查重→创建TR→冻结→通知）
curl -X POST http://localhost:3000/api/fireblocks/test/inbound \
  -H "Content-Type: application/json" \
  -d '{
    "fromWallet": "0xExternalSender",
    "toWallet": "0xOurVault",
    "amount": "2.0",
    "asset": "ETH",
    "email": "test@example.com"
  }'

# 2. 查看事件详情，确认 frozen=true
curl http://localhost:3000/api/fireblocks/webhook/recent | jq '.data[0]'

# 3. 模拟 Sumsub 推送批准事件，验证自动解冻
curl -X POST http://localhost:3000/api/tr/webhook \
  -H "Content-Type: application/json" \
  -d '{
    "type": "applicantKytTxnApproved",
    "applicantId": "<步骤1响应中的 applicantId>",
    "kytTxnId": "<步骤1响应中的 trTxnId，如有>"
  }'

# 4. 再次查看事件，确认 unfrozenAt 已写入
curl http://localhost:3000/api/fireblocks/webhook/recent | jq '.data[0]'
```

### 7.5 常见问题排查

**问题：Sumsub API 返回 401 `app-token-signature-mismatch`**
- 常规原因：检查 `.env` 中 `SUMSUB_APP_TOKEN` 和 `SUMSUB_SECRET_KEY` 是否正确；确认使用的是沙盒 Token（`sbx:` 前缀）而非生产 Token
- **特殊原因（查询参数含特殊字符）**：若请求路径的 query string 中含有 `( ) ! * '` 等字符（典型场景：Level 名称如 `Level 1 (v4): MS_ 2.07.26`），`encodeURIComponent` 不会转义这些字符，但 Sumsub 服务端签名校验时会将其归一化为百分号编码，导致本地 HMAC 与服务端重建的路径不一致。解决方式：使用 `tr.js` 中的 `strictEncode()` 而非原生 `encodeURIComponent()` 处理这类参数

**问题：入金交易创建 Travel Rule 后没有被冻结**
- 检查 `FIREBLOCKS_API_KEY` 和 `auth/fireblocks_secret.key` 是否配置正确（`fbClient.isConfigured()` 返回 false 会跳过冻结）
- 检查该笔交易的 `trStatus` 是否为 `created` 或 `sdk_created`——如果查重命中了已有 TR 记录（`trStatus='existing'`），系统会跳过冻结（视为已处理过）
- Fireblocks 冻结 API **仅支持入金交易**，如果误对出金交易调用会收到 `HTTP 400 code:1434 "Outbound transaction is not supported for freeze"`，这是预期行为

**问题：Sumsub 推送了 `applicantKytTxnApproved` 但交易没有自动解冻**
- 最常见原因：服务在冻结之后、Sumsub 推送之前发生过重启，`freezeStore` 内存映射已丢失。用 `POST /api/fireblocks/freeze/register` 手动恢复映射（见 4.6 节），再让 Sumsub 重新推送一次（Dashboard 事件历史 Resend，或本地模拟 `POST /api/tr/webhook`）
- 检查 Webhook payload 中的 `applicantId` / `kytTxnId` 是否与冻结时存入 `freezeStore` 的 key 一致

**问题：WebSDK 里创建的 Applicant 名字显示为 `John Sandbox Mock-Doe`，与预填的 `applicantInfo` 不符**
- 这不是数据错误：Applicant 创建 API（`/resources/applicants`）里的 `info.firstName/lastName` 会正确保存你传入的值，可通过 `GET /resources/applicants/{id}/one` 验证
- 该 Mock 姓名来自 **Sumsub Sandbox 环境自带的"生成测试证件"功能**——WebSDK 证件采集步骤中有一个测试便利按钮，点击后会用系统内置假证件完成 OCR，审核结果里的姓名来自这张假证件而非 Applicant 的 `info` 字段
- 排查方法：确认 externalUserId 是否为 `level-<uuid>` 或 `preview-random-<random>` 格式——这类命名是 Sumsub Dashboard 里直接点击某 Level 的"Test/Preview"按钮生成的会话，完全绕过了本系统的 API，不代表本系统的 Bug
- 规避方式：测试证件采集步骤时手动上传自定义图片，不要点"生成测试证件"快捷按钮；或直接调用 `POST /resources/applicants/{id}/info/idDoc` API 提交证件图片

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
- [ ] **确认生产环境个人/企业 KYC/KYB Level 名称**，设置 `KYC_LEVEL_INDIVIDUAL` / `KYC_LEVEL_COMPANY`（沙盒与生产的 Level 名称可能不同，务必与 Sumsub 客户成功团队逐一核实）
- [ ] 在生产 Dashboard 中确认 Travel Rule 相关 Webhook 事件（`applicantKytTxnApproved` / `Rejected` / `AwaitingUser`）已订阅
- [ ] 根据业务需求调整 `TR_SDK_TTL_SECS`（默认 1 小时）

### 8.2 Fireblocks 配置

- [ ] 获取生产环境 Fireblocks API Key，设置 `FIREBLOCKS_API_KEY`
- [ ] 下载生产环境 RSA 私钥，放置于 `auth/fireblocks_secret.key`
- [ ] 获取生产环境 Webhook 公钥（PEM 格式），设置 `FIREBLOCKS_PUBLIC_KEY`
- [ ] 在 Fireblocks Console 配置 Webhook URL：`https://prod-domain.com/api/fireblocks/webhook`
- [ ] 订阅 `TRANSACTION_CREATED` 事件类型
- [ ] **确认生产环境冻结/解冻 API 权限已开通**（部分 Fireblocks 工作区需要额外申请启用交易冻结功能）

### 8.3 冻结状态持久化（生产环境必须完成）

- [ ] 将 `txn-freeze-store.js` 从纯内存 `Map` 改造为持久化存储（推荐 SQLite 或复用已有的 PostgreSQL/Redis），确保服务重启后已冻结交易仍可被 Sumsub 后续 Webhook 正确解冻
- [ ] 改造后验证：模拟"冻结 → 重启服务 → Sumsub 推送批准事件 → 自动解冻"全链路，确认无需人工介入
- [ ] 保留 `POST /api/fireblocks/freeze/register` 作为运维应急工具，即使已做持久化也建议保留

### 8.4 邮件服务

- [ ] 将 Mailtrap 替换为生产 SMTP（SendGrid / AWS SES / Postmark 等）
- [ ] 更新 `MAILTRAP_HOST` / `MAILTRAP_PORT` / `MAILTRAP_USER` / `MAILTRAP_PASS`
- [ ] 配置发件人信息 `EMAIL_FROM_NAME` / `EMAIL_FROM_ADDRESS`
- [ ] 验证发件域名 SPF / DKIM 记录，确保邮件不进垃圾箱
- [ ] 设置 `DEFAULT_NOTIFY_EMAIL` 为合规团队邮箱

### 8.5 应用部署

- [ ] 设置 `APP_BASE_URL` 为生产域名（`https://prod-domain.com`）
- [ ] 配置 HTTPS（TLS 证书），Sumsub SDK 要求 HTTPS 环境
- [ ] 移除 `ngrok` 服务（从 docker-compose.yml 中删除 ngrok 部分）
- [ ] 设置 `NODE_ENV=production` 和 `LOG_LEVEL=info`
- [ ] 配置容器重启策略（`restart: always`）

### 8.6 数据持久化（可选但推荐）

- [ ] 完成 PostgreSQL 集成，将 Webhook 事件写入数据库（替代内存缓存）
- [ ] 配置数据库备份策略
- [ ] 接入 Redis 持久化（AOF 模式），防止重启丢失缓存数据

### 8.7 监控与告警

- [ ] 配置 `/health` 端点的外部健康检查（每 30 秒）
- [ ] 监控 Webhook 签名验证失败率（出现时发告警）
- [ ] 监控邮件发送失败率
- [ ] 设置 Sumsub TR 状态变更告警（通过 Sumsub Webhook）
- [ ] **监控"已冻结但长时间未解冻/未拒绝"的交易**（可能是 Sumsub Webhook 未送达或 freezeStore 状态丢失），设置超时告警

### 8.8 安全加固

- [ ] 生产环境关闭或限制访问测试接口 `/api/fireblocks/test/*` 和 `/api/fireblocks/freeze/register`
- [ ] 确认 `.env` 文件不在 Git 仓库中（已在 `.gitignore`）
- [ ] 定期轮换 API Key 和 Webhook Secret
- [ ] 限制 Docker 容器网络，只暴露必要端口

---

## 附录：系统文件结构

```
sumsub_test_env/
├── src/
│   ├── index.js              # 应用入口，Express 服务器
│   ├── config.js             # 配置中心（所有环境变量解析，含 KYC Level 配置）
│   ├── tr.js                 # Travel Rule 模块（路由 + 服务函数 + Applicant KYC/KYB 管理）
│   ├── fireblocks.js         # Fireblocks Webhook 处理器（出金分支1/2 + 入金 After Deposit）
│   ├── fireblocks-client.js  # Fireblocks REST API 客户端（JWT 鉴权 + 冻结/解冻）
│   └── txn-freeze-store.js   # 冻结状态映射（进程内存 Map，双 key 存储）
├── public/
│   ├── travel-rule.html      # 用户 Travel Rule/KYC 确认页面（Step0 KYC + TR WebSDK）
│   ├── api-tester.html       # 开发者 API 测试工具
│   ├── test-cases.html       # 集成测试用例页面
│   └── index.html            # 主控制台页面
├── scripts/
│   └── test-mock-tr.js       # CLI 测试脚本
├── docker/
│   └── init.sql              # PostgreSQL 初始化 SQL
├── auth/
│   └── fireblocks_secret.key # Fireblocks RSA 私钥（不入 Git）
├── react-app/                # React 前端应用（独立 Vite 项目）
├── docs/
│   ├── PRD.md                # 产品需求文档（中文）
│   ├── PRD_EN.md             # 产品需求文档（英文）
│   ├── INTEGRATION_GUIDE.md  # 本文档（中文）
│   └── INTEGRATION_GUIDE_EN.md # 本文档（英文）
├── .env                      # 环境变量（不入 Git）
├── docker-compose.yml        # Docker 服务编排
├── Dockerfile                 # Node.js 应用镜像
└── package.json               # NPM 依赖与脚本
```

---

*文档结束 — 如遇问题请联系开发团队或查阅 Sumsub / Fireblocks 官方文档*
