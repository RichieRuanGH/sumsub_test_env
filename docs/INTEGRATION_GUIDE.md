# 集成使用说明书

**项目**：Fireblocks × Sumsub Travel Rule 合规集成平台
**版本**：v2.3
**适用对象**：后端开发工程师、DevOps、合规技术集成人员
**最后更新**：2026-07-13

---

## 目录

1. [快速启动](#1-快速启动)
2. [环境变量配置](#2-环境变量配置)
3. [核心模块说明](#3-核心模块说明)
4. [后台业务逻辑独立调用指南](#4-后台业务逻辑独立调用指南)
5. [API 接口使用指南](#5-api-接口使用指南)
6. [前端页面使用指南](#6-前端页面使用指南)
7. [Webhook 集成说明](#7-webhook-集成说明)
8. [测试与调试](#8-测试与调试)
9. [正式环境集成 Checklist](#9-正式环境集成-checklist)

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
KYC_LEVEL_INDIVIDUAL=Level 1: OTC_MS 10.07.26
KYC_LEVEL_COMPANY=basic-kyb-level OTC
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
  "timestamp": "2026-07-12T...",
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
2. Sumsub 控制台的 Webhook URL（见第 7 节）
3. Fireblocks 控制台的 Webhook URL（见第 7 节）

**每次修改代码后需要 `docker compose restart app` 才能生效**（Node.js `require()` 在进程启动时缓存模块，热更新仅对 `npm run dev` 的 nodemon 模式有效）。`public/` 目录为静态资源，通过 volume 挂载，修改前端文件无需重启容器。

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
| `KYC_LEVEL_INDIVIDUAL` | 否 | `Level 1: OTC_MS 10.07.26` | 个人客户 Applicant 创建时使用的 KYC Level |
| `KYC_LEVEL_COMPANY` | 否 | `basic-kyb-level OTC` | 企业客户 Applicant 创建时使用的 KYB Level |
| `FIREBLOCKS_API_KEY` | 否 | — | Fireblocks REST API Key（钱包地址查询 + 冻结/解冻均需要） |
| `FIREBLOCKS_PUBLIC_KEY` | 否 | 内置沙盒公钥 | 生产环境 Webhook RSA 公钥（PEM 格式） |
| `FIREBLOCKS_NETWORK_TYPE` | 否 | `testnet` | 默认/单 Workspace 凭证是 `mainnet` 还是 `testnet`，决定它读写哪套「资产 → 通用币种/链」对照表（见 [ASSET_CODE_MAPPING.md](ASSET_CODE_MAPPING.md)）；默认凭证连主网时必须设为 `mainnet` |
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

后端采用分层架构：**routes（HTTP 层）→ services（业务逻辑层）→ webhooks（签名验证）**，三层之间依赖关系单向，不存在循环引用。`config.js` 是所有层共用的配置中心。

```
src/
├── index.js               应用入口（Express 初始化 + 中间件 + 路由挂载）
├── config.js               配置中心
├── routes/                 HTTP 层：只解析请求、组装响应，业务逻辑委托给 services/
│   ├── tr-routes.js         /api/tr/*
│   ├── fireblocks-routes.js /api/fireblocks/*
│   └── wallet-routes.js     /api/wallet/*
├── services/                业务逻辑层：不依赖 Express，可被任何调用方直接 require()
│   ├── sumsub-client.js               Sumsub 签名 HTTP 客户端
│   ├── applicant-service.js           Applicant 查找/创建（KYC/KYB）
│   ├── travel-rule-service.js         Travel Rule 出金分支1（全自动）/分支2 + 入金 After Deposit + 链上哈希回传
│   ├── fireblocks-client.js           Fireblocks REST API 客户端（JWT）
│   ├── fireblocks-transaction-service.js  交易信息提取 + 核心业务编排
│   ├── freeze-coordinator-service.js  TR 状态变更 → 冻结/解冻联动
│   ├── freeze-store.js                冻结状态内存映射
│   ├── db-client.js                    PostgreSQL 客户端（可选依赖，未配置时优雅降级）
│   ├── applicant-review-store.js      待确认 Applicant 内存映射（KYC 持久化用）
│   ├── applicant-persistence-service.js  Applicant 创建+审核通过后写入 travel_rule_applicants 表
│   ├── counterparty-profile-service.js   出金受益人档案 CRUD（travel_rule_counterparty_profiles 表）
│   ├── counterparty-profile-capture-store.js  待捕获受益人档案内存映射
│   ├── counterparty-profile-capture-service.js  分支2 审核通过后自动捕获受益人身份+VASP 并持久化
│   ├── tr-hash-sync-store.js          待回传链上哈希内存映射
│   ├── tr-hash-sync-service.js        出金交易链上确认后，将哈希 PATCH 回传给 Sumsub
│   ├── pending-store-utils.js          「待定关联表」按 applicantId 查找的共享工具（被上面两组 xxx-capture/sync-service 复用，避免重复实现）
│   ├── vasp-directory-service.js       Sumsub VASP 目录本地缓存（travel_rule_vasp_cache 表，独立工具）
│   ├── wallet-address-service.js      钱包地址白名单导入 + 关联 Applicant（入金全自动化）
│   ├── event-log-store.js             通用事件日志环形缓冲区工厂
│   ├── fb-event-log.js / tr-event-log.js  基于上者的单例事件日志
│   └── notification-service.js        邮件通知（共享 mailer + 两套模板）
└── webhooks/                Webhook 签名验证
    ├── fireblocks-signature.js  RSA-SHA512 验签 + payload 解析
    └── sumsub-signature.js      HMAC-SHA256 验签
```

**依赖关系图**（全部单向，无循环引用）：

```
routes/*-routes.js
   → services/*-service.js、services/*-event-log.js、services/freeze-store.js、webhooks/*

services/freeze-coordinator-service.js
   → services/freeze-store.js、services/fireblocks-client.js、services/fb-event-log.js

services/fireblocks-transaction-service.js
   → services/fireblocks-client.js、services/applicant-service.js、
     services/travel-rule-service.js、services/notification-service.js、services/freeze-store.js、
     services/tr-hash-sync-service.js、services/counterparty-profile-service.js、
     services/counterparty-profile-capture-service.js

services/tr-hash-sync-service.js、services/counterparty-profile-capture-service.js
   → 各自的 *-store.js、services/pending-store-utils.js（applicantId 查找共享工具）
   → services/travel-rule-service.js（仅 tr-hash-sync-service.js，调用 updateTravelRuleHash）
   → services/sumsub-client.js（仅 counterparty-profile-capture-service.js，直接 GET KYT 详情）

services/applicant-service.js
   → services/sumsub-client.js、services/applicant-review-store.js（登记待确认条目）

services/applicant-persistence-service.js、services/counterparty-profile-service.js、
services/vasp-directory-service.js
   → services/db-client.js（未配置时优雅降级，不影响主流程）

services/travel-rule-service.js、services/wallet-address-service.js、services/vasp-directory-service.js
   → services/sumsub-client.js

services/sumsub-client.js、services/fireblocks-client.js、services/notification-service.js、services/db-client.js
   → config.js
```

路由文件（`routes/*-routes.js`）**只导出 Express router 本身**，不再像旧版那样把额外属性（`.service`、`.fbWebhookStore`）挂在 router 对象上——任何需要业务逻辑或事件历史的调用方直接 `require()` 对应的 `services/*` 模块即可，这也是第 4 节"独立调用"能够成立的基础。

### 3.1 config.js — 配置中心

**文件路径**：[src/config.js](../src/config.js)

所有环境变量在此统一解析，其他模块通过 `require('../config')`（`services/`、`routes/`、`webhooks/` 目录下）或 `require('./config')`（`src/` 根目录下）访问，禁止在其他文件直接读 `process.env`。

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

### 3.2 services/sumsub-client.js — Sumsub 签名 HTTP 客户端

**文件路径**：[src/services/sumsub-client.js](../src/services/sumsub-client.js)

最底层的通信模块，只负责签名与发请求，不含任何业务逻辑：

```javascript
const { sumsubGet, sumsubPost, sumsubDelete, sumsubPatch, strictEncode, resolveEnv, sign } =
  require('./services/sumsub-client');
```

**Sumsub API 签名机制**：每次调用自动生成 HMAC-SHA256 签名头：
```
X-App-Token:      <appToken>
X-App-Access-Ts:  <unix_timestamp>
X-App-Access-Sig: HMAC-SHA256(secretKey, ts + METHOD + path + bodyStr)
```

**签名参数严格编码（`strictEncode()`）**：`encodeURIComponent` 不会转义 `( ) ! * '` 这几个字符，但 Sumsub 服务端在校验签名时会将其按百分号编码规范化，导致本地计算的 HMAC 与服务端重建的请求路径不一致（`401 app-token-signature-mismatch`）。`strictEncode()` 对这几个字符做了额外转义，应用于 Applicant 创建时的 `levelName` 查询参数（KYC Level 名称本身含括号，如 `Level 1: OTC_MS 10.07.26`）。

### 3.3 services/applicant-service.js — Applicant 查找/创建

**文件路径**：[src/services/applicant-service.js](../src/services/applicant-service.js)

```javascript
const applicantService = require('./services/applicant-service');

applicantService.findApplicant(externalUserId, env)     // 按 userId 查找，不存在返回 null
applicantService.getApplicant(applicantId, env)          // 按 applicantId 获取详情
applicantService.getOrCreateApplicant(userId, options)   // 查找或创建，按 type 自动选 KYC/KYB Level
```

**Applicant KYC/KYB Level 自动匹配逻辑**（`getOrCreateApplicant`）：
```javascript
// options.levelName 未显式指定时，按客户类型自动选择：
const defaultKycLevel = type === 'company' ? kycLevelCompany : kycLevelIndividual;
```
该逻辑与 Travel Rule SDK 使用的 `trLevelName` 完全独立，二者互不覆盖。

### 3.4 services/travel-rule-service.js — Travel Rule 业务逻辑

**文件路径**：[src/services/travel-rule-service.js](../src/services/travel-rule-service.js)

```javascript
const trService = require('./services/travel-rule-service');

// 出金相关
trService.submitTravelRuleAutomated(applicant, txnInfo, counterpartyProfile, env)
  // 分支1（全自动）：已知发送方 applicant（含 type/info，来自 Sumsub 返回值，无需额外查库）
  // + 已知受益人身份/VASP internalId（counterpartyProfile，来自 counterparty-profile-service.js）时，
  // 跳过 SDK，直接 POST /resources/applicants/{applicantId}/kyt/txns/-/data 提交完整 TR 数据
trService.formatTxnDate(date)   // 格式化为 Sumsub 要求的 "YYYY-MM-DD HH:mm:ss+0000"（UTC），供上面的函数使用
trService.initWebSDKToken(userId, txnInfo, env)              // 分支2：无已知受益人档案时，生成出金 WebSDK Token

// 入金 After Deposit 相关
trService.findInboundTxn(paymentTxnId, beneficiaryWallet, env, { counterpartyWallet, amount })
  // 查重：paymentTxnId 可用时仅凭它判定（最可靠的唯一标识）；不可用时要求同时提供
  // 发送方钱包 + 受益人钱包 + 金额，金额按 ±1 范围匹配，三者缺一律判定为「未找到」
  // 供 fireblocks-transaction-service.js 的自动化入金流程调用，参数要求故意收紧（见下方 queryInboundTxns 的区别说明）
trService.queryInboundTxns({ paymentTxnId, beneficiaryWallet, counterpartyWallet, currencyCode, cryptoChain, amountMin, amountMax, txnDateFrom, txnDateTo, limit }, env)
  // （v2.4 新增）灵活查询，供「入金检查」面板人工核对：只按调用方实际提供的字段组合查询，
  // 不要求任何字段齐全，返回原始候选记录数组（而非单条 found 布尔值）——与 findInboundTxn
  // 是两个不同用途的函数：后者服务自动化查重（故意严格，避免误判漏冻结），前者服务人工判断
trService.createInboundTravelRule(applicant, txnInfo, env)  // 直接 API 创建入金 TR（POST /resources/applicants/{id}/kyt/txns/-/data，无需任何 Dashboard 开通）
trService.initInboundWebSDK(txnInfo, env)        // WebSDK 降级方案（direction=in）

// 链上哈希回传
trService.updateTravelRuleHash(kytTxnId, txnHash, env)
  // PATCH /resources/kyt/txns/{kytTxnId}/data/info，出金交易链上确认后由 tr-hash-sync-service.js 调用
```

> **v2.3 变更说明**：原分支1（`findExistingCase` + `submitTravelRuleDirect`，按“钱包在 KYT 里是否已有记录”判断、提交扁平请求体）已完全删除并替换为上面的 `submitTravelRuleAutomated`——新逻辑改为按“是否已持久化受益人身份+VASP 档案”判断（见 3.16 节 `counterparty-profile-service.js`），提交端点、请求体结构也随之改为 Sumsub 官方文档描述的全自动方案（`applicant`/`counterparty` 嵌套对象 + `institutionInfo.internalId`）。分支2（WebSDK 收集）本身的逻辑未受影响。
>
> **v2.4 新增**：`travel-rule.html` 的「入金 Inbound」标签页新增「🔍 入金检查」卡片，供对方未主动提供 `beneficiaryTxnId` 时人工核对 + 手动发起 After Deposit 流程——Step A 调用 `GET /api/tr/txns/query-inbound`（`queryInboundTxns()`）查询是否已有记录，Step B 确认没有后调用 `POST /api/tr/txns/inbound`（`createInboundTravelRule()`）手动创建。
>
> **2026-08-08 修复**：此前这里记的"已知限制：`POST /resources/kyt/txns` 在本沙盒账号上返回 404（Dashboard 未启用规则包）"是误诊——真正原因是 `createInboundTravelRule()` 用的端点/请求体格式本身与官方文档不符（裸端点 `POST /resources/kyt/txns`，是 v2.2 就已判定错误、v2.3 出金分支1已废弃替换的旧格式），不是账号权限问题。已按官方文档 [After Deposit: Create Incoming Data Exchange](https://docs.sumsub.com/docs/after-deposit-create-incoming-data-exchange) 改为 `POST /resources/applicants/{applicantId}/kyt/txns/-/data`（与出金分支1同一接口，需先解析/创建 Applicant；`info.paymentTxnId` 链上哈希为必填字段），用真实沙盒账号验证成功创建记录，无需联系 Sumsub 开通任何权限。

### 3.4.1 Sumsub `POST /resources/applicants/{applicantId}/kyt/txns/-/data` 已知坑点

Sumsub 官方文档标注该端点应使用 `Content-Type: application/x-ndjson`，但实测对**单条记录**提交会返回 `HTTP 415 Unsupported Media Type`（该 Content-Type 更可能是给"一次提交多条"的批量场景用的）。`submitTravelRuleAutomated()` 因此改用 `sumsubPost()` 的默认 `application/json`，已验证可正常返回完整 Travel Rule 记录。如果未来需要批量提交，可通过 `sumsubPost(path, body, env, { contentType: 'application/x-ndjson' })` 显式指定（见 3.2 节）。

### 3.5 services/fireblocks-client.js — Fireblocks REST API 客户端

**文件路径**：[src/services/fireblocks-client.js](../src/services/fireblocks-client.js)

仅在 `FIREBLOCKS_API_KEY` 和私钥文件均已配置时启用（通过 `isConfigured()` 检查）。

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
{ "uri": "/v1/transactions/{txId}/freeze", "nonce": "<uuid>", "iat": <now>,
  "exp": <now+30>, "sub": "<apiKey>", "bodyHash": "<sha256(body)>" }
```
JWT 使用 `auth/fireblocks_secret.key` 中的 RSA 私钥以 RS256 算法签名，TTL 30 秒。

### 3.6 services/fireblocks-transaction-service.js — 核心业务编排

**文件路径**：[src/services/fireblocks-transaction-service.js](../src/services/fireblocks-transaction-service.js)

出金/入金全部业务流程的编排中心，纯业务逻辑、不含 Express 依赖：

```javascript
const txnService = require('./services/fireblocks-transaction-service');

txnService.extractTxnInfo(data, resourceId)          // 从 Fireblocks webhook data 提取标准化交易信息
txnService.handleTransactionCreated(data, env, resourceId)  // 主编排：出金分支1/2 或入金 After Deposit
```

**`handleTransactionCreated` 调用链**：

```
extractTxnInfo()                ← 按 source.type/destination.type 判断方向
  ↓
if direction==='in':
    步骤1 trService.findInboundTxn()                  ← 查重
      ├── found=true  → 跳过创建，trStatus='existing'
      └── found=false → 步骤2a trService.createInboundTravelRule()（直接 API）
                           ├── 成功 → trStatus='created'
                           └── 404 → 步骤2b applicantService.getOrCreateApplicant() + trService.initInboundWebSDK()
                                        → trStatus='sdk_created'
    步骤3（仅当 trStatus 为 created/sdk_created）：
        fbClient.freezeTransaction(txnInfo.txnId)      ← 冻结该笔入金交易
        freezeStore.set(trTxnId, entry)
        freezeStore.set('app:'+applicantId, entry)
    步骤4 notify.sendTransactionEmail(...)             ← 发送通知邮件
else:
    applicantService.getOrCreateApplicant(userId)   ← 分支1/2 共用，身份信息直接来自 Sumsub 返回值
      ↓
    counterpartyProfileService.findProfile({ applicantId, counterpartyWallet: toWallet, env })
      ├── 找到 → trService.submitTravelRuleAutomated()   ← 分支1（全自动，跳过 SDK）
      │           trHashSync.registerPendingSync({ kytTxnId 已知 })  ← 登记待回传哈希（3.15节）
      │
      └── 找不到 → trService.initWebSDKToken()            ← 分支2（不变）
                     ↓
                  trHashSync.registerPendingSync({ kytTxnId: null }) ← 待 applicantKytTxnCreated 补全
                     ↓
                  counterpartyCapture.registerPendingCapture(...)   ← 登记待捕获受益人档案（3.14节）
                     ↓
                  notify.sendTransactionEmail(...) ← 发 SDK 链接邮件
```

`action` 字段在两条分支下分别固定为 `'direct_submit'`（分支1）和 `'websdk_created'`（分支2），与 v2.2 及更早版本完全一致，前端事件面板的徽标渲染逻辑无需改动。

**方向判断依据**（对照 Fireblocks 官方文档）：

| `source.type` | `destination.type` | 判断结果 |
|----------------|---------------------|---------|
| `VAULT_ACCOUNT` / `INTERNAL_WALLET` | 任意 | 出金（out） |
| `UNKNOWN` / `ONE_TIME_ADDRESS` / `EXTERNAL_WALLET` 等外部类型 | `VAULT_ACCOUNT` / `INTERNAL_WALLET` | 入金（in） |

### 3.7 services/freeze-coordinator-service.js — 冻结/解冻联动

**文件路径**：[src/services/freeze-coordinator-service.js](../src/services/freeze-coordinator-service.js)

```javascript
const freezeCoordinator = require('./services/freeze-coordinator-service');
freezeCoordinator.handleTrStatusChange(payload)  // applicantKytTxnApproved → 解冻；Rejected → 保持冻结
```

内部依赖 `services/freeze-store.js`（查找冻结记录）、`services/fireblocks-client.js`（调用解冻 API）、`services/fb-event-log.js`（把冻结/解冻状态回写到事件面板）——三者都是叶子模块，不存在循环依赖，因此不再需要旧版 `tr.js` 里那种懒加载 `require('./fireblocks')` 的循环引用 hack。

### 3.8 services/freeze-store.js — 冻结状态映射

**文件路径**：[src/services/freeze-store.js](../src/services/freeze-store.js)

进程内存 `Map`，双 key 策略：

```javascript
// key 1: Sumsub Travel Rule 交易 ID（直接 API 场景已知）
freezeStore.set(trTxnId, entry);
// key 2: 'app:' + applicantId（WebSDK 场景下 TR txnId 尚未生成，用 applicantId 兜底）
freezeStore.set(`app:${applicantId}`, entry);
// 两个 key 指向同一个 entry 对象，任一 key 更新后另一 key 读到的也是最新状态
```

**已知限制**：该 Map 完全在内存中，服务重启即清空。如需在重启后恢复某笔交易的冻结映射，可调用 `POST /api/fireblocks/freeze/register`（见第 5.6 节）手动重新注册。生产环境上线前必须将其改造为持久化存储（SQLite / PostgreSQL / Redis），详见第 9 节 Checklist。

### 3.9 services/event-log-store.js、fb-event-log.js、tr-event-log.js — 事件日志

**文件路径**：[src/services/event-log-store.js](../src/services/event-log-store.js)

通用环形缓冲区工厂，`fb-event-log.js`（容量 20，Fireblocks 事件）和 `tr-event-log.js`（容量 50，Sumsub Webhook 事件）都是基于它创建的单例：

```javascript
const fbEventLog = require('./services/fb-event-log');
fbEventLog.add(event)          // 新事件插入最前面，超出容量自动丢弃最旧一条
fbEventLog.recent(limit)       // 取最近 N 条
fbEventLog.find(predicate)     // 按条件查找（返回原对象引用，可直接修改字段）
fbEventLog.at(index)           // 按索引取（供 /resend-email 用 index 定位事件）
```

### 3.10 services/notification-service.js — 邮件通知

**文件路径**：[src/services/notification-service.js](../src/services/notification-service.js)

两个历史上独立演化的邮件发送函数共享同一个 mailer 单例，但各自模板保持原样：

```javascript
const notify = require('./services/notification-service');
notify.sendOutboundManualEmail({ toEmail, toName, sdkToken, amount, currencyCode, direction, fromWallet, toWallet, txnId })
  // 供 /api/tr/init/out 手动测试路由使用
notify.sendTransactionEmail({ toEmail, toName, sdkToken, txnInfo })
  // 供 Fireblocks Webhook 驱动的出金/入金真实流程使用（含入金无 SDK 链接的纯通知场景）
```

### 3.11 webhooks/fireblocks-signature.js、sumsub-signature.js — 签名验证

**文件路径**：[src/webhooks/fireblocks-signature.js](../src/webhooks/fireblocks-signature.js)、[src/webhooks/sumsub-signature.js](../src/webhooks/sumsub-signature.js)

```javascript
const { verifyFireblocksSignature, parseWebhookPayload } = require('./webhooks/fireblocks-signature');
// 使用 RSA 公钥验证 fireblocks-signature 请求头（Base64 编码）
crypto.createVerify('RSA-SHA512').update(rawBodyString).verify(publicKey, signature, 'base64')

const { verifySumsubSignature } = require('./webhooks/sumsub-signature');
// HMAC-SHA256(WEBHOOK_SECRET, rawBody) 与 x-payload-digest 请求头比对
```
生产环境务必将 `FIREBLOCKS_PUBLIC_KEY` 设置为生产公钥（沙盒和生产使用不同公钥）。

### 3.12 routes/tr-routes.js、fireblocks-routes.js — HTTP 路由层

**文件路径**：[src/routes/tr-routes.js](../src/routes/tr-routes.js)、[src/routes/fireblocks-routes.js](../src/routes/fireblocks-routes.js)

只做三件事：解析 `req.body`/`req.query`、调用对应的 `services/*` 函数、组装 JSON 响应。不包含任何业务判断逻辑——这也是为什么第 4 节可以在完全不启动 Express 的情况下复用同一套业务逻辑。

### 3.13 index.js — 应用入口

**文件路径**：[src/index.js](../src/index.js)

负责 Express 应用初始化、中间件配置、路由挂载（`routes/tr-routes.js`、`routes/fireblocks-routes.js`、`routes/wallet-routes.js`）和旧版 KYC 接口（`/api/sumsub/*`，单环境、遗留）。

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

### 3.14 services/db-client.js — PostgreSQL 客户端

**文件路径**：[src/services/db-client.js](../src/services/db-client.js)

```javascript
const dbClient = require('./services/db-client');
dbClient.isConfigured()      // 是否已设置 DATABASE_URL
dbClient.query(text, params) // 执行 SQL，未配置数据库时抛异常，调用方应先检查 isConfigured()
```

**核心约定**：本项目里所有依赖 Postgres 的模块（`applicant-persistence-service.js`、`counterparty-profile-service.js`、`vasp-directory-service.js`）都遵循同一个"fail-open"约定——`isConfigured()` 返回 `false`，或 `query()` 抛异常时，一律 `console.warn` 后静默降级（返回 `null`/空数组/跳过写入），绝不向上抛出异常影响 Sumsub/Fireblocks Webhook 主流程。数据库仅作为"锦上添花"的持久化层，不是任何核心合规流程的硬依赖。

### 3.15 services/applicant-review-store.js、applicant-persistence-service.js — KYC Applicant 持久化

**文件路径**：[src/services/applicant-review-store.js](../src/services/applicant-review-store.js)、[src/services/applicant-persistence-service.js](../src/services/applicant-persistence-service.js)

将「本系统自己创建（非复用已有）→ Sumsub 确认创建完成 → Sumsub 审核通过（`reviewAnswer=GREEN`）」三个条件全部满足的 Applicant 写入 `travel_rule_applicants` 表，供前端下拉框选择发送方/受益人。

```javascript
const applicantPersist = require('./services/applicant-persistence-service');
applicantPersist.handleApplicantCreatedWebhook(payload)   // Webhook: applicantCreated
applicantPersist.handleApplicantReviewedWebhook(payload)  // Webhook: applicantReviewed（仅 GREEN 才写入）
applicantPersist.listApprovedApplicants({ type, env })    // 供 GET /api/tr/applicants 使用
```

`applicant-review-store.js` 是进程内存 `Map`（key: `sumsubApplicantId`），由 `applicant-service.js` 的 `getOrCreateApplicant()` 在真正新建 Applicant 时写入待确认条目（见 3.3 节），两个 Webhook 条件都满足后由本服务写库并清除该条目。

### 3.16 services/counterparty-profile-service.js、counterparty-profile-capture-store.js、counterparty-profile-capture-service.js — 出金受益人档案自动捕获

**文件路径**：[src/services/counterparty-profile-service.js](../src/services/counterparty-profile-service.js)、[src/services/counterparty-profile-capture-store.js](../src/services/counterparty-profile-capture-store.js)、[src/services/counterparty-profile-capture-service.js](../src/services/counterparty-profile-capture-service.js)

记录"发送方 applicant → 受益人钱包"这一对关系已收集到的身份信息（类型、姓名/公司名、对方 VASP `internalId`），是 3.4 节新分支1「全自动提交」的核心依据——本质上是把分支2 WebSDK 已经收集过、但过去从未持久化的信息存下来，下次同一对发送方/受益人组合出金时就能跳过 SDK。

```javascript
const profileService = require('./services/counterparty-profile-service');
profileService.findProfile({ applicantId, counterpartyWallet, env })  // 查表，未配置/未命中均返回 null
profileService.saveProfile({ applicantId, senderWallet, counterpartyWallet,
  counterpartyType, counterpartyInfo, counterpartyVaspInternalId, currencyCode, cryptoChain, env })  // upsert

const counterpartyCapture = require('./services/counterparty-profile-capture-service');
counterpartyCapture.registerPendingCapture({ fbTxnId, applicantId, senderWallet, counterpartyWallet, ... })
  // 分支2提交后登记待捕获条目
counterpartyCapture.handleApplicantKytTxnCreatedWebhook(payload)   // 补全 kytTxnId
counterpartyCapture.handleApplicantKytTxnApprovedWebhook(payload)  // 审核通过 → GET 完整 KYT 记录 → 提取
  // counterparty.{type,firstName,lastName,companyName,paymentMethod.accountId,institutionInfo.internalId}
  // → profileService.saveProfile()
```

**触发链**（分支2 WebSDK 场景）：
```
fireblocks-transaction-service.js 分支2提交后
  → counterpartyCapture.registerPendingCapture()（kytTxnId 尚未知，占位 null）
  ↓ Sumsub Webhook: applicantKytTxnCreated
  → counterpartyCapture.handleApplicantKytTxnCreatedWebhook()（补全 kytTxnId）
  ↓ Sumsub Webhook: applicantKytTxnApproved
  → counterpartyCapture.handleApplicantKytTxnApprovedWebhook()
      → GET /resources/kyt/txns/{kytTxnId} → profileService.saveProfile()
```
数据库不可用、KYT 记录里没有 `counterparty` 字段、或写入失败，均只 `console.warn`，不影响冻结/解冻联动等其他并列执行的 Webhook 处理逻辑。

### 3.17 services/tr-hash-sync-store.js、tr-hash-sync-service.js — 出金链上哈希回传

**文件路径**：[src/services/tr-hash-sync-store.js](../src/services/tr-hash-sync-store.js)、[src/services/tr-hash-sync-service.js](../src/services/tr-hash-sync-service.js)

出金交易在链上确认完成后，把区块链交易哈希通过 `PATCH /resources/kyt/txns/{kytTxnId}/data/info`（请求体 `{ paymentTxnId }`）回传给 Sumsub 对应的 Travel Rule 记录，需要等待两个异步条件都满足：

```javascript
const trHashSync = require('./services/tr-hash-sync-service');
trHashSync.registerPendingSync({ fbTxnId, applicantId, env, kytTxnId })
  // 出金分支1/2提交后登记；分支1此时 kytTxnId 已知，分支2传 null 待补全
trHashSync.handleApplicantKytTxnCreatedWebhook(payload)      // 补全 kytTxnId（仅分支2需要）
trHashSync.handleTransactionCompleted(fbTxnId, txnHash)      // Fireblocks 交易完成 Webhook 触发，补上 txnHash
```
两个字段都不为 `null` 时自动调用 `trService.updateTravelRuleHash()` 并清除该条目。**已知限制**：纯内存 `Map`，服务重启即丢失——如果交易在重启前后跨越了这段窗口，回传会漏掉，需要人工通过 `POST /api/tr/proxy` 手动 PATCH 补齐（用法同 5.4 节）。

> **✅ 2026-08-08 更正（此前记为"Sumsub 侧限制"，实为误诊）**：`PATCH /resources/kyt/txns/{kytTxnId}/data` 恒返回 `404` 的原因**不是**账号权限，而是**路径和字段名都不对**——官方字段是 `info.paymentTxnId`（与创建 TR 记录时同一字段），对应端点是 `PATCH .../data/info`。已修正为 `PATCH /resources/kyt/txns/{kytTxnId}/data/info` + 请求体 `{ paymentTxnId: <txHash> }`（commit `26359ec`），与项目里一直正常工作的手工补录端点 `PATCH /api/tr/txns/:txnId/hash` 保持一致。不需要联系 Sumsub 开通任何权限。
>
> 这与本文 3.16 节记录的入金直接 API "404 = 未启用规则包"是**同一类误诊**：两处都是端点/请求体格式错误被当成了账号侧配置问题。

### 3.18 services/pending-store-utils.js — 「待定关联表」共享查找工具

**文件路径**：[src/services/pending-store-utils.js](../src/services/pending-store-utils.js)

```javascript
const { findPendingByApplicantId } = require('./services/pending-store-utils');
findPendingByApplicantId(store, applicantId)
  // 在给定的 Map 中查找 applicantId 匹配、且 kytTxnId 仍为 null 的待定条目
```
`tr-hash-sync-service.js`（3.17 节）和 `counterparty-profile-capture-service.js`（3.16 节）都需要在收到 `applicantKytTxnCreated` Webhook 时执行这个完全相同的查找逻辑（只是操作各自的 Map），抽成这个共享小工具避免逐字重复。这是本项目目前唯一一处被抽成公共函数的"待定关联表"逻辑——`freeze-store.js`、`applicant-review-store.js` 仍各自实现自己的查找方式，因为它们的 key 结构和触发条件不完全相同（如 3.8 节 `freeze-store.js` 的双 key 策略），强行统一收益不大，暂未合并。

### 3.19 services/vasp-directory-service.js — VASP 目录本地缓存

**文件路径**：[src/services/vasp-directory-service.js](../src/services/vasp-directory-service.js)

```javascript
const vaspDirectory = require('./services/vasp-directory-service');
vaspDirectory.refreshVaspCache(env)     // 分页拉取 GET /resources/vasps/-;hidden=false,$null 全量并 upsert 到本地表
vaspDirectory.listCachedVasps(query)    // 按名称模糊查询本地缓存
```
**注意**：这不是 3.4 节全自动提交的硬依赖——受益人 VASP 的 `internalId` 是 `counterparty-profile-capture-service.js` 直接从已完成的 KYT 记录里捕获的（3.16 节），不依赖这张缓存表。本服务是一个独立工具，主要供未来人工/前端选择 VASP 时使用（如"从已知 VASP 列表选择对方机构"这类下拉框场景）。

### 3.20 services/wallet-address-service.js、routes/wallet-routes.js — 钱包地址白名单

**文件路径**：[src/services/wallet-address-service.js](../src/services/wallet-address-service.js)、[src/routes/wallet-routes.js](../src/routes/wallet-routes.js)

独立模块，只依赖 `sumsub-client.js`，与 Travel Rule / KYC / Fireblocks 现有业务逻辑完全解耦（无调用方，供有需要时按需接入）：

```javascript
const walletService = require('./services/wallet-address-service');
walletService.hashWalletAddress(walletAddress)              // SHA-256 Base64 哈希（本地计算，不调用 Sumsub API）
walletService.importWalletAddresses(entries, env)           // POST /resources/kyt/walletAddress/import（批量导入白名单，单批 ≤10000 条）
walletService.linkWalletToApplicant(applicantId, paymentData, env)  // POST /resources/applicants/{id}/payments（关联钱包到已存在 Applicant）
```
**前置条件**（均为 Sumsub 后台配置，代码无法控制）：账号需在 Sumsub 系统中注册为 VASP，否则导入接口会拒绝请求；关联完成后还需在 Dashboard → Transactions and Travel Rule → Travel Rule Settings 中将 Automated Wallet Ownership and Applicant Data Confirmation 设为 Automated validation，入站 Travel Rule 数据传输自动化才会真正生效。

---

### 3.21 services/company-client-*.js、company-outbound-service.js、automation-event-persistence-service.js、routes/company-client-routes.js — 出金 Travel Rule 自动化场景1

**文件路径**：[src/services/company-client-persistence-service.js](../src/services/company-client-persistence-service.js)、[src/services/company-client-service.js](../src/services/company-client-service.js)、[src/services/company-outbound-service.js](../src/services/company-outbound-service.js)、[src/services/automation-event-persistence-service.js](../src/services/automation-event-persistence-service.js)、[src/routes/company-client-routes.js](../src/routes/company-client-routes.js)

四个规划中的出金自动化场景的第一个：本公司企业客户提前手动登记 KYB 身份 + Fireblocks Vault 归属关系，出金 webhook 到达时尽量全自动完成 Travel Rule 提交。四个文件职责划分（沿用项目一贯的 persistence / business-logic 拆分惯例）：

- **`company-client-persistence-service.js`**：`travel_rule_company_clients` / `travel_rule_company_client_vaults` 两张表的纯读写。`findClientByVaultOrAddress()` 是唯一会被出金主流程（非管理 API）调用的函数，数据库不可用/查询失败一律返回 `null`（等价于"未命中登记客户"），绝不抛出中断 webhook 处理
- **`automation-event-persistence-service.js`**：`travel_rule_automation_events` 表的读写，是新监控面板 `GET /api/company-clients/automation-events` 的唯一数据源
- **`company-client-service.js`**：管理侧业务逻辑（供 `company-client-routes.js` 调用）——创建客户时先调 Sumsub `POST /resources/applicants?levelName=`（`type=company`）成功后再落库，避免出现"本地已建、Sumsub 未建"的孤儿记录；`addVaultBinding()` 同时写入本地绑定表 + 调用 `wallet-address-service.js` 的 `linkWalletToApplicant()`（Sumsub `POST /resources/applicants/{id}/payments`）
- **`company-outbound-service.js`**：`tryHandle(txnInfo, envName)` 是 `fireblocks-transaction-service.js` 出金主流程调用的唯一入口，插入在钱包地址校验之后、通用分支1/2的 `applicantService.getOrCreateApplicant()` 调用之前：

```javascript
const companyResult = await companyOutboundService.tryHandle(txnInfo, envName);
if (companyResult.handled) return companyResult;  // 命中登记客户，本场景接管，不再走下面的通用流程
// 未命中（handled:false）→ 原代码继续往下执行，行为完全不变
```

命中后按以下顺序处理，任一分支的返回值 `handled` 均为 `true`：

1. `kyb_status !== 'approved'` → 记 `matched_kyb_pending` 事件，不提交不冻结，等下次交易重试
2. 有已知受益人档案（`counterparty-profile-service.js`，与 F-03 分支1 共用同一张表）→ `trService.submitTravelRuleAutomated()` 全自动提交，`match_status='matched_auto_submitted'`
3. 无受益人档案 → `trService.initWebSDKToken()` + `counterparty-profile-capture-service.js` 登记待捕获（与 F-03 分支2 完全同一套闭环，下次同一 (applicant, 对方钱包) 出金即可命中第2步全自动），邮件发到该客户的 `notify_email`（不是 `txnInfo.userEmail`）

`handleKytOutcome(payload)` 供 `tr-routes.js` 的 `applicantKytTxnApproved`/`applicantKytTxnRejected` 分支调用：按 `kytTxnId` 命中本场景的事件才处理（未命中说明不是本场景产生的 TR 记录），更新 `tr_outcome` 并调用 `notification-service.js` 新增的 `sendAutomationOutcomeEmail()` 发结果通知邮件。`company-client-service.js` 的 `handleApplicantReviewedWebhook(payload)` 供 `applicantReviewed` 分支调用，按 `sumsub_applicant_id` 命中才更新 `kyb_status`，与既有的 `applicant-persistence-service.js` 处理并列执行、互不干扰。

独立 SQL 文件 [docker/init_company_outbound.sql](../docker/init_company_outbound.sql)（不与主 `init.sql` 混合），随 `docker-compose.yml` 新增的第二条 volume 挂载条目一并加载到 `/docker-entrypoint-initdb.d/`。

---

### 3.22 services/unhosted-wallet-service.js — 出金 Unhosted Wallet 钱包所有权验证

**文件路径**：[src/services/unhosted-wallet-service.js](../src/services/unhosted-wallet-service.js)

官方流程见 [Unhosted Wallet Verification](https://docs.sumsub.com/docs/unhosted-wallet-verification)。`handleOnHold(payload, envName)` 供 `tr-routes.js` 的 `applicantKytOnHold` 分支调用，与既有的 `freezeCoordinator.handleTrStatusChange` / `incomingTransfer.handleOnHold` 并列执行——内部先取交易详情判断是否属于"我方出金交易因 Unhosted Wallet 被挂起"，不属于则直接返回，不影响另外两个处理器。

```javascript
// modules/src/travel-rule/travel-rule.service.js 新增的两个 API 封装（已用真实沙盒账号验证）
trService.getApplicantAction(actionId, envName)
  // GET /resources/applicantActions/{actionId}/one
  // 返回值 review.levelName 是生成验证链接必须的 level；review.reviewStatus === 'completed'
  // 表示该 (applicant, 钱包) 组合此前已验证过，Sumsub 会跳过重复验证直接放行
trService.generateWebSDKLink({ levelName, externalUserId, ttlInSecs }, envName)
  // POST /resources/sdkIntegrations/levels/{levelName}/websdkLink
  // body 只需 { ttlInSecs, externalUserId }，返回 { url } —— 一个 Sumsub 直接签发的外部链接，
  // 不同于本项目 /travel-rule.html?token= 的内部 WebSDK 集成方式
```

**检测逻辑**（`isUnhostedWallet()`）：`GET /resources/kyt/txns/{id}/one` 的响应里，`typedTags` 数组含 label 形如 `"Assumed Unhosted Wallet"` 的项即可判定（已用真实沙盒记录验证），`data.counterparty.paymentMethod.type === 'unhostedWallet'` 作为兜底。`applicantActionId` 从 `scoringResult.applicantActions[0].applicantActionId` 取得。

**收件人解析**（`resolveRecipient()`）：不新建任何表/内存 store，依次尝试两条已有的持久化查询——

```javascript
automationEventPersist.getByTrTxnId(kytTxnId)     // （新增只读查询）命中 F-16 公司出金自动化场景 → company_client_id → notify_email
fbTxnPersist.findByTrTxnId(kytTxnId)              // （新增只读查询）命中 F-02 通用分支1/2 场景 → user_email
```

**顺带修复的两处 `tr_txn_id` 落库缺口**（否则上面第二条查询永远查不到数据）：

1. `fireblocks-transaction-service.js` 分支1（`direct_submit`）的返回值此前只在嵌套的 `result.id` 里有 Sumsub TR 记录 ID，顶层没有 `trTxnId` 字段，导致 `fireblocks-routes.js` 的 `recordEvent()` 落库时 `tr_txn_id` 恒为空——已补上 `trTxnId: result?.id || result?.txnId || null`。
2. 分支2（WebSDK）场景下，Sumsub TR 记录延后生成，此前 `tr-hash-sync-service.js` 的 `applicantKytTxnCreated` 回调只把 `kytTxnId` 补进了内存态的 `tr-hash-sync-store.js`，从未回填进持久化表——已在同一处加了一行 `fbTxnPersist.updateFreezeState(entry.fbTxnId, { trTxnId: kytTxnId })`（复用已有的通用局部更新函数，未新增函数）。

**邮件**：`notification-service.js` 新增 `sendWalletVerificationEmail({toEmail, toName, sdkUrl, txnInfo})`，复用 `sendTransactionEmail` 已有的 `buildTransactionEmailHtml()` 表格/按钮结构（新增 `headerTitle`/`headerSubtitle`/`introText`/`buttonText` 四个可选覆盖参数），只换文案不新建模板。

**去重**：`handleOnHold()` 内部维护一个纯内存 `Set`（已处理过的 kytTxnId），避免 Sumsub webhook 重发导致重复发送验证邮件——与 `freeze-store.js`/`tr-hash-sync-store.js` 同一约定，重启即丢失，最坏情况是重启窗口期内重发一次，不影响合规结果本身。

**结果闭环**：验证通过/拒绝仍以 `applicantKytTxnApproved`/`applicantKytTxnRejected` 收尾，复用 3.21 节已有的 `companyOutboundService.handleKytOutcome()`（结果通知邮件）和 `freezeCoordinator.handleTrStatusChange()`，本文件不重复处理；命中 F-16 场景时额外调用 `automationEventPersist.updateOutcomeByTrTxnId(kytTxnId, { trOutcome: 'on_hold' })`（复用既有更新函数），前端 `renderCompanyAutomationEvents()` 已有的 `on_hold` 徽标无需改动即可展示。

---

### 3.23 services/counterparty-directory-service.js、routes/counterparty-directory-routes.js — 交易对手地址簿

**文件路径**：[src/services/counterparty-directory-service.js](../src/services/counterparty-directory-service.js)、[src/routes/counterparty-directory-routes.js](../src/routes/counterparty-directory-routes.js)

纯本地表 CRUD，不涉及任何 Sumsub API 调用，因此不像 `company-client-service.js` 那样需要 persistence/business-logic 两层拆分，单文件即可（与 `vasp-directory-service.js`/`wallet-address-service.js` 的简单封装风格一致）：

```javascript
const directoryService = require('./services/counterparty-directory-service');
directoryService.createEntry({ label?, counterpartyType, counterpartyInfo, walletAddress, currencyCode?, cryptoChain?, vaspInternalId?, fireblocksWorkspaceId?, companyClientId?, env?, notes? })
directoryService.listEntries({ workspaceId?, companyClientId?, type?, env?, q?, limit? })  // 查询失败返回空数组，前端优雅降级 / returns [] on failure, frontend degrades gracefully
directoryService.getEntry(id)
directoryService.updateEntry(id, patch)
directoryService.deleteEntry(id)
```

与 F-13 自动捕获写入的 `counterparty-profile-service.js`/`travel_rule_counterparty_profiles` 是两张不同用途的表：后者是分支1全自动提交的合规判断依据（系统自动写入，键为 `applicant_id + counterparty_wallet_address`），前者是人工维护的通讯录（服务表单填写体验，不参与任何自动化合规判断，键为独立自增 `id`，`company_client_id` 只是可选的关联标注）。

**前端联动**（`public/js/travel-rule.js`，新增函数 `onSelectOutboundDirectory()`/`onSelectDirectSubmitDirectory()`/`onSelectDirectSubmitSender()`/`onSelectInboundCheckDirectory()`）：出金 Step1（`o-cpd-select` → 填 `o-to`/`o-cur`/`o-chain`）、Direct-submit（`ds-cpd-select` → 填全部 `ds-cp-*` 受益人字段；`ds-sender-select` → 复用 3.21 节已有的 `/api/company-clients` 接口，填全部 `ds-app-*` 发送方字段，并调用 `GET /api/company-clients/:id/vaults` 一并带出已绑定的钱包地址）、入金检查 Step B（`ic-cpd-select` → 填 `ic-fromwallet`/`ic-cur`/`ic-c-chain`）。已用真实沙盒账号验证：按这套联动逻辑组装出的 Direct-submit 请求可被 Sumsub 正常接受并生成 Travel Rule 记录。

---

## 4. 后台业务逻辑独立调用指南

`services/` 目录下的每个模块都是**普通 Node.js 模块**，只依赖 `config.js` 和彼此，不依赖 Express、不依赖 `req`/`res`。这意味着任何未来的调用方——CLI 脚本、另一个 Node 服务、消息队列消费者、定时任务——都可以直接 `require()` 这些模块来复用完全相同的业务逻辑，无需经过 HTTP 层，也无需启动本应用的 Express 服务器。

### 4.1 前提

- 调用方需要能访问同一个 `.env`（或等价的环境变量），因为 `services/sumsub-client.js`、`services/fireblocks-client.js` 都通过 `config.js` 读取凭证
- 若调用方与本项目在同一个 Node 进程/同一份 `node_modules` 内（例如 `scripts/` 目录下的脚本），直接用相对路径 `require('../src/services/...')` 即可
- 若调用方是完全独立的项目，需要把 `src/services/`、`src/config.js`（以及它们各自的依赖：`axios`、`nodemailer`）一并复制或作为内部包引入

### 4.2 示例：脚本中直接创建 Applicant 并生成 KYC WebSDK Token

不经过 `POST /api/tr/kyc/access-token` 这层 HTTP 路由，直接调用底层服务：

```javascript
// 例如 scripts/create-applicant.js
const applicantService = require('../src/services/applicant-service');
const { sumsubPost }    = require('../src/services/sumsub-client');
const config            = require('../src/config');

async function main() {
  const { created, applicant } = await applicantService.getOrCreateApplicant('user_001', {
    type: 'individual',
    info: { firstName: 'Richie', lastName: 'Ruan', country: 'AUS' },
    env: 'sandbox',
  });

  const levelName = config.sumsub.kycLevelIndividual;
  const tokenData = await sumsubPost('/resources/accessTokens/sdk', {
    userId: 'user_001', levelName, ttlInSecs: 3600,
  }, 'sandbox');

  console.log({ created, applicantId: applicant.id, token: tokenData.token });
}

main();
```

### 4.3 示例：在非 Express 触发源中处理一笔 Fireblocks 交易

假设未来接入的不是 Fireblocks 官方 Webhook，而是从一个消息队列（如 SQS/RabbitMQ）里消费交易事件——业务逻辑完全复用，只是触发方式从"HTTP POST"换成"队列消费者回调"：

```javascript
const txnService = require('../src/services/fireblocks-transaction-service');

async function onQueueMessage(fireblocksEventData, resourceId) {
  const result = await txnService.handleTransactionCreated(
    fireblocksEventData,
    'sandbox',   // 或按业务规则动态选择 env
    resourceId
  );
  // result.action: 'direct_submit' | 'websdk_created' | 'inbound_tr' | 'skipped'
  console.log(`处理完成: action=${result.action}, trStatus=${result.trStatus}`);
}
```

`handleTransactionCreated` 内部已经完成了方向判断、查重、TR 提交/WebSDK 降级、冻结、发邮件、事件日志更新（若需要接入独立事件日志，可另外调用 `services/fb-event-log.js` 的 `.add()`）——调用方不需要重新实现任何一步。

### 4.4 示例：独立触发冻结/解冻联动（不经过 `/api/tr/webhook`）

```javascript
const freezeCoordinator = require('../src/services/freeze-coordinator-service');

// 假设从别的渠道（而非 Sumsub HTTP Webhook）获知了 TR 审核结果
await freezeCoordinator.handleTrStatusChange({
  type: 'applicantKytTxnApproved',   // 或 'applicantKytTxnRejected'
  applicantId: '6a4...',
  kytTxnId: 'd162baeb-...',
});
```

### 4.5 复用边界与注意事项

- **状态类模块是进程内单例**：`services/freeze-store.js`、`services/fb-event-log.js`、`services/tr-event-log.js` 都是模块级别的单例（`module.exports = new Map()` / `createEventLogStore(...)`），若调用方与 Express 应用运行在同一个 Node 进程内，会共享同一份内存状态；若运行在不同进程/不同机器，则各自持有独立状态——这种场景下务必先完成第 9.3 节要求的持久化改造，否则冻结记录无法跨进程共享
- **不要绕过 `applicant-service.js` 直接拼 Sumsub API**：Applicant 创建涉及 KYC/KYB Level 的自动选择逻辑（3.3 节），直接用 `sumsub-client.js` 裸调用 `/resources/applicants` 容易漏掉这层业务规则
- **`fireblocks-client.js` 的 JWT 有 30 秒 TTL**：不要缓存/复用生成的 JWT，每次调用都会重新生成，属于正常行为

---

## 5. API 接口使用指南

### 5.1 检查/创建 Applicant + 获取 KYC/KYB WebSDK Token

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
    "levelName": "Level 1: OTC_MS 10.07.26",
    "token": "_act-sbx-...",       // KYC WebSDK Token
    "userId": "user_001"
  }
}
```

将 `applicantId` 记录下来，后续调用 `/api/tr/init/out` 时传入，强制复用同一条 Applicant（见 5.2 节）。

### 5.2 生成 Travel Rule SDK Token（出金）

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

### 5.3 查询 KYT 交易列表

```bash
GET /api/tr/txns?limit=10&offset=0&direction=out&env=sandbox
```

**参数说明**：
- `limit`：每页数量（默认 10）
- `direction`：`in` / `out`（可选，不填返回所有）
- `wallet`：按发送方钱包地址过滤

### 5.4 通用 API 代理（调试用）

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

### 5.5 重发 TR/KYC 邮件

```bash
POST /api/fireblocks/resend-email
Content-Type: application/json

{
  "index": 0,                     # 事件日志中的索引（0=最新，参见 3.9 节 fb-event-log.js）
  "email": "other@example.com"   # 可选，覆盖原收件人
}
```

系统会根据事件方向自动选择重新生成 Token 的方式：出金调用 `initWebSDKToken`，入金调用 `initInboundWebSDK`。

### 5.6 恢复冻结记录（服务重启后使用）

**用途**：`services/freeze-store.js` 是纯内存 Map，服务重启（`docker compose restart app`）后所有冻结映射都会丢失。如果此时还有交易处于"已冻结、等待 Sumsub 后续 Webhook 解冻"的状态，需要手动把这笔映射重新注册回去，否则 Sumsub 推送的 `applicantKytTxnApproved` 将找不到对应的 `fbTxnId`，无法自动解冻。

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

### 5.7 模拟出金/入金测试

```bash
POST /api/fireblocks/test/outbound
POST /api/fireblocks/test/inbound
```

参数与 5.1/5.2 节类似（`fromWallet` / `toWallet` / `amount` / `asset` / `email` / `name` / `env`），触发与真实 Webhook 完全相同的业务逻辑（内部同样调用 `services/fireblocks-transaction-service.js` 的 `handleTransactionCreated`），但跳过签名验证。**入金测试会完整走一遍 After Deposit 流程（查重 → 提交 TR → 冻结 → 通知）**。

### 5.8 查询已批准 Applicant 列表

**用途**：供前端下拉框选择已完成 KYC/KYB 且审核通过的发送方/受益人（数据来自 3.15 节的持久化流程）。

```bash
GET /api/tr/applicants?type=individual&env=sandbox
```
数据库未配置或查询失败时返回 `{ items: [] }`，前端应据此回退为手动输入。

### 5.9 VASP 目录本地缓存（调试/管理用）

```bash
# 从 Sumsub 全量拉取 VASP 列表并刷新本地缓存表
POST /api/tr/vasps/refresh
Content-Type: application/json
{ "env": "sandbox" }

# 按名称模糊查询本地缓存
GET /api/tr/vasps?q=Binance
```
对应 3.19 节 `vasp-directory-service.js`，非核心合规流程依赖，仅供人工/前端选择 VASP 时使用。

### 5.10 钱包地址白名单（Wallet Address Book）

**用途**：批量导入钱包地址到 Sumsub 白名单地址簿，并将钱包关联到已存在的 Applicant，用于入站 Travel Rule 数据传输自动化（详见 3.20 节）。路由前缀为 `/api/wallet`（独立挂载，不在 `/api/tr` 下）。

```bash
# 批量导入钱包地址（单批最多 10000 条）
POST /api/wallet/import
Content-Type: application/json
{
  "entries": [
    { "walletAddress": "0xAbc...", "asset": "ETH", "chain": "ETH" }
  ],
  "env": "sandbox"
}

# 本地计算钱包地址的 SHA-256 Base64 哈希（不调用 Sumsub API，调试/校验用）
POST /api/wallet/hash
{ "walletAddress": "0xAbc..." }

# 将钱包地址关联到指定 Applicant
POST /api/wallet/applicants/:applicantId/link
Content-Type: application/json
{
  "externalId": "payment_001",
  "data": { "cryptoChain": "ETH", "currencyCode": "ETH", "accountIdentifier": "0xAbc..." },
  "env": "sandbox"
}
```
**前置条件**：账号需在 Sumsub 系统中注册为 VASP；关联完成后还需在 Dashboard → Transactions and Travel Rule → Travel Rule Settings 中启用 Automated validation。

---

## 6. 前端页面使用指南

前端为纯静态 HTML + 原生 JS（无构建步骤），由 Express `express.static('public')` 直接提供服务。每个页面的 JS 逻辑已从内联 `<script>` 中抽离到 `public/js/` 下的独立文件，页面本身只保留 HTML 结构和 `<script src="...">` 引用：

```
public/
├── js/
│   ├── dom-utils.js     共享 DOM 快捷函数 g()/v()（三个主页面共用，字节级去重）
│   ├── index.js         index.html 的逻辑（健康检查轮询）
│   ├── travel-rule.js   travel-rule.html 的逻辑（Step0 KYC + TR WebSDK + 事件面板）
│   ├── test-cases.js    test-cases.html 的逻辑（预置测试用例）
│   └── api-tester.js    api-tester.html 的逻辑（通用 API 调试台）
├── index.html
├── travel-rule.html
├── test-cases.html
└── api-tester.html
```

这些 `<script>` 标签均为经典（非 `type="module"`）脚本，页面内的 `onclick="fn()"` 等内联事件属性引用的函数在全局作用域声明，加载顺序、执行时机与之前的内联 `<script>` 完全一致，未改变任何页面行为。

### 6.1 Travel Rule / KYC 页面 `/travel-rule.html`

**出金（Outbound）标签页结构**：

| 步骤 | 卡片标题 | 说明 |
|------|---------|------|
| Step 0 | 客户 Applicant 检查/创建（KYC） | 选择个人/企业类型 + 填写基础信息，点击"检查/创建 Applicant"调用 `POST /api/tr/kyc/access-token`；成功后可点"启动 KYC WebSDK"进行身份/尽职调查验证 |
| Step 1 | 填写出金交易参数 | 钱包地址、金额、币种、Travel Rule SDK Level 等 |
| Step 2 | 获取 SDK Token | 调用 `/api/tr/init/out`，**强制要求 Step 0 已成功且 userId 未变更**，否则弹窗提示先完成 Step 0 |
| Step 3 | 启动 WebSDK | 加载 Sumsub WebSDK 组件，用户完成 Travel Rule 信息填写 |
| Step 4 | 事件日志 | 实时显示每一步操作结果 |

**入金（Inbound）标签页**：手动生成入金 SDK Token（`beneficiaryTxnId` 需从出金方查询结果中获取）；新增「🔍 入金检查」卡片（v2.4，对方未提供 `beneficiaryTxnId` 时使用）——Step A 灵活查询是否已有记录，Step B 确认没有后手动创建 `direction=in` 的 Travel Rule 交易。

**查询交易 / Webhook / FB Webhook 标签页**：查询 KYT 交易记录、查看 Sumsub 和 Fireblocks 的 Webhook 事件日志（含冻结🔒/解冻🔓/TR拒绝⛔状态徽标）。

**公司出金自动化标签页（v2.4 新增，对应 F-16）**：三个子面板——① 客户管理（KYB 字段表单 + `POST /api/company-clients` 创建 + 客户列表）；② Vault/Payment 绑定（选客户 + 填 vaultAccountId/address/assetId + `POST /api/company-clients/:id/vaults`）；③ 自动化事件监控（`GET /api/company-clients/automation-events`，可按客户/匹配状态筛选）。三个面板均在 `window.onload` 时预加载一次，也可用各自的"刷新"按钮手动重载。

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

### 6.2 API 测试器 `/api-tester.html`

提供所有后端 API 的可视化调用界面，适合开发调试：

- 左侧 API 列表（按分组展示，支持搜索）
- 右侧请求表单（自动填充示例参数）
- 响应结果高亮显示
- 支持 Sandbox / Production 环境切换

### 6.3 测试用例页面 `/test-cases.html`

预置了完整的集成测试场景，包括：
- 出金流程（分支1 / 分支2，含个人/企业 Applicant 类型切换）
- 入金 After Deposit 流程
- WebSDK Token 生成
- Webhook 接收验证

每个测试用例可独立执行，自动比对期望结果。

---

## 7. Webhook 集成说明

### 7.1 Sumsub Webhook 配置

1. 登录 [Sumsub 控制台](https://cockpit.sumsub.com) → Settings → Webhooks
2. 添加 Webhook URL：`https://your-app.com/api/tr/webhook`
3. 复制 Sumsub 生成的 Webhook Secret，填入 `.env` 的 `WEBHOOK_SECRET`
4. 选择需要订阅的事件类型，**必须包含**：`applicantKytTxnApproved`、`applicantKytTxnRejected`、`applicantKytTxnAwaitingUser`（驱动冻结/解冻联动）、`applicantKytTxnCreated`（驱动链上哈希回传 + 受益人档案捕获的 kytTxnId 补全）、`applicantCreated`、`applicantReviewed`（驱动 KYC Applicant 持久化，见 3.15 节）

**签名验证**：Sumsub 在每个 Webhook 请求的 `x-payload-digest` 头中携带 HMAC-SHA256 签名，由 `webhooks/sumsub-signature.js` 的 `verifySumsubSignature()` 校验：

```
HMAC-SHA256(WEBHOOK_SECRET, rawBody) → hex string
```

不一致时返回 HTTP 403。

**事件分发**（`routes/tr-routes.js` 的 `POST /webhook` 处理器，同一事件类型可能被多个 service 并列订阅、互不干扰）：

```
applicantKytTxnApproved  → freezeCoordinator.handleTrStatusChange()          （解冻，3.7 节）
                          → counterpartyCapture.handleApplicantKytTxnApprovedWebhook()（捕获受益人档案，3.16 节）
applicantKytTxnRejected  → freezeCoordinator.handleTrStatusChange()          （保持冻结，记录 trRejectedAt）
applicantKytTxnAwaitingUser → 仅记录日志，交易保持冻结
applicantCreated         → applicantPersist.handleApplicantCreatedWebhook()   （KYC 持久化条件1，3.15 节）
applicantReviewed        → applicantPersist.handleApplicantReviewedWebhook()  （KYC 持久化条件2，仅 GREEN 才写库）
applicantKytTxnCreated   → trHashSync.handleApplicantKytTxnCreatedWebhook()          （补全待回传哈希的 kytTxnId，3.17 节）
                          → counterpartyCapture.handleApplicantKytTxnCreatedWebhook() （补全待捕获档案的 kytTxnId，3.16 节）
```

**如果 Sumsub 未按预期推送 Webhook**：先检查 Dashboard 中该 App 的 Webhook 是否已启用（新建 App 默认可能未开启），事件历史里也可以手动点击某条事件的 "Resend" 重新触发一次，或本地直接模拟：

```bash
curl -X POST http://localhost:3000/api/tr/webhook \
  -H "Content-Type: application/json" \
  -d '{"type":"applicantKytTxnApproved","applicantId":"...","kytTxnId":"..."}'
```

### 7.2 Fireblocks Webhook 配置

1. 登录 [Fireblocks Console](https://console.fireblocks.io) → Settings → Webhooks
2. 添加 Webhook URL：`https://your-app.com/api/fireblocks/webhook`
3. 选择事件类型：`TRANSACTION_CREATED`（触发出金/入金 TR 提交）、`TRANSACTION_STATUS_UPDATED`（`status=COMPLETED` 时触发链上哈希回传，见 3.17 节）

**签名验证**：Fireblocks 使用 RSA-SHA512 非对称签名，通过 `fireblocks-signature` 请求头传递 Base64 编码的签名，由 `webhooks/fireblocks-signature.js` 的 `verifyFireblocksSignature()` 校验。

**链上哈希回传触发**（`routes/fireblocks-routes.js` 的 `POST /webhook` 处理器）：`transaction.status.updated`（或旧格式 `TRANSACTION_STATUS_UPDATED`）且 `data.status === 'COMPLETED'` 时，从 `data.txHash` 取出链上哈希，调用 `trHashSync.handleTransactionCompleted(fbTxnId, txHash)`；若该笔交易并非本系统提交过 TR（`tr-hash-sync-store.js` 里查不到条目）则静默忽略，不影响其他交易。

**生产环境公钥获取**：
- 沙盒公钥：已内置在 `src/config.js` 中（`FIREBLOCKS_SANDBOX_PUBLIC_KEY`）
- 生产公钥：从 Fireblocks Console 下载，通过 `FIREBLOCKS_PUBLIC_KEY` 环境变量配置（PEM 格式）

**重要**：Webhook 处理器在返回 HTTP 200 **之后**才执行业务逻辑，防止处理超时导致 Fireblocks 重发。

### 7.3 用户邮箱提取规则

Fireblocks Webhook 本身不携带用户邮箱，`services/fireblocks-transaction-service.js` 的 `extractTxnInfo()` 按以下优先级提取：

```
data.customerRefId       → 若含 '@' 则作为邮箱
data.source.customerRefId → 同上
↓（以上均无时）
DEFAULT_NOTIFY_EMAIL     → .env 中配置的默认通知邮箱
```

**实际集成建议**：在 Fireblocks 创建交易时，将用户邮箱设置为交易的 `customerRefId` 字段，系统会自动提取并发送邮件给该用户。

---

## 8. 测试与调试

### 8.1 CLI 测试脚本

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

`scripts/test-mock-tr.js` 通过 `axios` 调用本地 HTTP API（`/api/fireblocks/test/*`），不直接 `require()` `src/services/*`，因此不受后端目录结构调整影响；若想绕开 HTTP 直接调用业务逻辑做脚本化测试，可参照第 4 节的写法。

### 8.2 验证 Sumsub 连接

```bash
# 健康检查（确认凭证已配置）
curl http://localhost:3000/health

# 查询 KYT 交易列表（验证 API 连通性）
curl "http://localhost:3000/api/tr/txns?limit=5"

# 查看元数据（确认环境配置）
curl http://localhost:3000/api/tr/meta
```

### 8.3 查看 Webhook 事件历史

```bash
# 查看最近 Fireblocks Webhook 事件（含冻结/解冻状态）
curl http://localhost:3000/api/fireblocks/webhook/recent

# 查看最近 Sumsub Webhook 事件
curl http://localhost:3000/api/tr/webhook/recent
```

### 8.4 完整入金冻结/解冻流程手动验证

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

### 8.5 常见问题排查

**问题：Sumsub API 返回 401 `app-token-signature-mismatch`**
- 常规原因：检查 `.env` 中 `SUMSUB_APP_TOKEN` 和 `SUMSUB_SECRET_KEY` 是否正确；确认使用的是沙盒 Token（`sbx:` 前缀）而非生产 Token
- **特殊原因（查询参数含特殊字符）**：若请求路径的 query string 中含有 `( ) ! * '` 等字符（典型场景：Level 名称如 `Level 1: OTC_MS 10.07.26`），`encodeURIComponent` 不会转义这些字符，但 Sumsub 服务端签名校验时会将其归一化为百分号编码，导致本地 HMAC 与服务端重建的路径不一致。解决方式：使用 `services/sumsub-client.js` 中的 `strictEncode()` 而非原生 `encodeURIComponent()` 处理这类参数

**问题：入金交易创建 Travel Rule 后没有被冻结**
- 检查 `FIREBLOCKS_API_KEY` 和 `auth/fireblocks_secret.key` 是否配置正确（`services/fireblocks-client.js` 的 `isConfigured()` 返回 false 会跳过冻结）
- 检查该笔交易的 `trStatus` 是否为 `created` 或 `sdk_created`——如果查重命中了已有 TR 记录（`trStatus='existing'`），系统会跳过冻结（视为已处理过）
- Fireblocks 冻结 API **仅支持入金交易**，如果误对出金交易调用会收到 `HTTP 400 code:1434 "Outbound transaction is not supported for freeze"`，这是预期行为

**问题：Sumsub 推送了 `applicantKytTxnApproved` 但交易没有自动解冻**
- 最常见原因：服务在冻结之后、Sumsub 推送之前发生过重启，`services/freeze-store.js` 内存映射已丢失。用 `POST /api/fireblocks/freeze/register` 手动恢复映射（见 5.6 节），再让 Sumsub 重新推送一次（Dashboard 事件历史 Resend，或本地模拟 `POST /api/tr/webhook`）
- 检查 Webhook payload 中的 `applicantId` / `kytTxnId` 是否与冻结时存入 `freeze-store.js` 的 key 一致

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

## 9. 正式环境集成 Checklist

完成以下所有步骤后，系统可在生产环境运行。

### 9.1 Sumsub 配置

- [ ] 在 Sumsub 生产控制台创建 App，获取生产 `APP_TOKEN` 和 `SECRET_KEY`
- [ ] 设置 `SUMSUB_APP_TOKEN_PRODUCTION` 和 `SUMSUB_SECRET_KEY_PRODUCTION`
- [ ] 在 Sumsub 生产控制台配置 Webhook URL：`https://prod-domain.com/api/tr/webhook`
- [ ] 复制生产 Webhook Secret，设置 `WEBHOOK_SECRET`
- [ ] 确认生产 Travel Rule Level 名称，设置 `TR_LEVEL_NAME`
- [ ] **确认生产环境个人/企业 KYC/KYB Level 名称**，设置 `KYC_LEVEL_INDIVIDUAL` / `KYC_LEVEL_COMPANY`（沙盒与生产的 Level 名称可能不同，务必与 Sumsub 客户成功团队逐一核实）
- [ ] 在生产 Dashboard 中确认 Travel Rule 相关 Webhook 事件（`applicantKytTxnApproved` / `Rejected` / `AwaitingUser`）已订阅
- [ ] 根据业务需求调整 `TR_SDK_TTL_SECS`（默认 1 小时）

### 9.2 Fireblocks 配置

- [ ] 获取生产环境 Fireblocks API Key，设置 `FIREBLOCKS_API_KEY`
- [ ] 下载生产环境 RSA 私钥，放置于 `auth/fireblocks_secret.key`
- [ ] 获取生产环境 Webhook 公钥（PEM 格式），设置 `FIREBLOCKS_PUBLIC_KEY`
- [ ] 在 Fireblocks Console 配置 Webhook URL：`https://prod-domain.com/api/fireblocks/webhook`
- [ ] 订阅 `TRANSACTION_CREATED` 事件类型
- [ ] **确认生产环境冻结/解冻 API 权限已开通**（部分 Fireblocks 工作区需要额外申请启用交易冻结功能）

### 9.3 冻结状态持久化（生产环境必须完成）

- [ ] 将 `services/freeze-store.js` 从纯内存 `Map` 改造为持久化存储（推荐 SQLite 或复用已有的 PostgreSQL/Redis），确保服务重启后已冻结交易仍可被 Sumsub 后续 Webhook 正确解冻——由于其余模块都是通过这一个文件访问冻结状态（未直接操作 Map），改造时只需替换该文件内部实现，调用方（`freeze-coordinator-service.js`、`fireblocks-transaction-service.js`、`fireblocks-routes.js`）无需改动
- [ ] 改造后验证：模拟"冻结 → 重启服务 → Sumsub 推送批准事件 → 自动解冻"全链路，确认无需人工介入
- [ ] 保留 `POST /api/fireblocks/freeze/register` 作为运维应急工具，即使已做持久化也建议保留

### 9.4 邮件服务

- [ ] 将 Mailtrap 替换为生产 SMTP（SendGrid / AWS SES / Postmark 等）
- [ ] 更新 `MAILTRAP_HOST` / `MAILTRAP_PORT` / `MAILTRAP_USER` / `MAILTRAP_PASS`
- [ ] 配置发件人信息 `EMAIL_FROM_NAME` / `EMAIL_FROM_ADDRESS`
- [ ] 验证发件域名 SPF / DKIM 记录，确保邮件不进垃圾箱
- [ ] 设置 `DEFAULT_NOTIFY_EMAIL` 为合规团队邮箱

### 9.5 应用部署

- [ ] 设置 `APP_BASE_URL` 为生产域名（`https://prod-domain.com`）
- [ ] 配置 HTTPS（TLS 证书），Sumsub SDK 要求 HTTPS 环境
- [ ] 移除 `ngrok` 服务（从 docker-compose.yml 中删除 ngrok 部分）
- [ ] 设置 `NODE_ENV=production` 和 `LOG_LEVEL=info`
- [ ] 配置容器重启策略（`restart: always`）

### 9.6 数据持久化

- [x] `travel_rule_applicants`（KYC 已批准 Applicant）、`travel_rule_counterparty_profiles`（出金受益人档案）、`travel_rule_vasp_cache`（VASP 目录缓存）三张表已建好并接入相应业务流程（见 3.15/3.16/3.19 节），数据库未配置时均优雅降级、不阻塞主流程
- [ ] Webhook 事件历史（`fb-event-log.js`/`tr-event-log.js`）目前仍是内存环形缓冲区，如需持久化需另行接入数据库
- [ ] 配置数据库备份策略
- [ ] 接入 Redis 持久化（AOF 模式），防止重启丢失缓存数据
- [x] ~~**确认 `PATCH /resources/kyt/txns/{kytTxnId}/data` 链上哈希回传接口在生产账号可用**~~ —— ✅ **已作废**：该 404 是端点/字段名错误导致的误诊，已于 2026-08-08 修正为 `PATCH .../data/info` + `{ paymentTxnId }`，无需 Sumsub 账号侧开通（详见 3.17 节）

### 9.7 监控与告警

- [ ] 配置 `/health` 端点的外部健康检查（每 30 秒）
- [ ] 监控 Webhook 签名验证失败率（出现时发告警）
- [ ] 监控邮件发送失败率
- [ ] 设置 Sumsub TR 状态变更告警（通过 Sumsub Webhook）
- [ ] **监控"已冻结但长时间未解冻/未拒绝"的交易**（可能是 Sumsub Webhook 未送达或 freeze-store 状态丢失），设置超时告警

### 9.8 安全加固

- [ ] 生产环境关闭或限制访问测试接口 `/api/fireblocks/test/*` 和 `/api/fireblocks/freeze/register`
- [ ] 确认 `.env` 文件不在 Git 仓库中（已在 `.gitignore`）
- [ ] 定期轮换 API Key 和 Webhook Secret
- [ ] 限制 Docker 容器网络，只暴露必要端口

---

## 附录：系统文件结构

```
sumsub_test_env/
├── src/
│   ├── index.js                            # 应用入口，Express 服务器 + 中间件 + 路由挂载
│   ├── config.js                           # 配置中心（所有环境变量解析，含 KYC Level 配置）
│   ├── routes/
│   │   ├── tr-routes.js                    # /api/tr/* 路由（薄控制器，业务逻辑委托给 services/）
│   │   ├── fireblocks-routes.js            # /api/fireblocks/* 路由
│   │   └── wallet-routes.js                # /api/wallet/* 路由（钱包地址白名单，独立模块）
│   ├── services/
│   │   ├── sumsub-client.js                # Sumsub 签名 HTTP 客户端
│   │   ├── applicant-service.js            # Applicant 查找/创建（KYC/KYB）
│   │   ├── travel-rule-service.js          # Travel Rule 出金分支1（全自动）/分支2 + 入金 After Deposit + 链上哈希回传
│   │   ├── fireblocks-client.js            # Fireblocks REST API 客户端（JWT 鉴权 + 冻结/解冻）
│   │   ├── fireblocks-transaction-service.js  # 交易信息提取 + 核心业务编排
│   │   ├── freeze-coordinator-service.js   # TR 状态变更 → 冻结/解冻联动
│   │   ├── freeze-store.js                 # 冻结状态内存映射（双 key 存储）
│   │   ├── db-client.js                    # PostgreSQL 客户端（可选依赖，未配置时优雅降级）
│   │   ├── applicant-review-store.js       # 待确认 Applicant 内存映射（KYC 持久化用）
│   │   ├── applicant-persistence-service.js  # Applicant 创建+审核通过后写入 travel_rule_applicants 表
│   │   ├── counterparty-profile-service.js       # 出金受益人档案 CRUD（travel_rule_counterparty_profiles 表）
│   │   ├── counterparty-profile-capture-store.js # 待捕获受益人档案内存映射
│   │   ├── counterparty-profile-capture-service.js # 分支2审核通过后自动捕获受益人身份+VASP并持久化
│   │   ├── tr-hash-sync-store.js           # 待回传链上哈希内存映射
│   │   ├── tr-hash-sync-service.js         # 出金交易链上确认后，将哈希 PATCH 回传给 Sumsub
│   │   ├── pending-store-utils.js          # 「待定关联表」按 applicantId 查找的共享工具
│   │   ├── vasp-directory-service.js       # Sumsub VASP 目录本地缓存（travel_rule_vasp_cache 表）
│   │   ├── wallet-address-service.js       # 钱包地址白名单导入 + 关联 Applicant
│   │   ├── event-log-store.js              # 通用事件日志环形缓冲区工厂
│   │   ├── fb-event-log.js                 # Fireblocks 事件日志单例（容量 20）
│   │   ├── tr-event-log.js                 # Sumsub Webhook 事件日志单例（容量 50）
│   │   └── notification-service.js         # 邮件通知（共享 mailer + 两套模板）
│   └── webhooks/
│       ├── fireblocks-signature.js         # RSA-SHA512 验签 + payload 解析
│       └── sumsub-signature.js             # HMAC-SHA256 验签
├── public/
│   ├── js/
│   │   ├── dom-utils.js                    # 共享 DOM 快捷函数（g/v）
│   │   ├── index.js                        # index.html 的逻辑
│   │   ├── travel-rule.js                  # travel-rule.html 的逻辑
│   │   ├── test-cases.js                   # test-cases.html 的逻辑
│   │   └── api-tester.js                   # api-tester.html 的逻辑
│   ├── travel-rule.html                    # 用户 Travel Rule/KYC 确认页面（Step0 KYC + TR WebSDK）
│   ├── api-tester.html                     # 开发者 API 测试工具
│   ├── test-cases.html                     # 集成测试用例页面
│   └── index.html                          # 主控制台页面
├── scripts/
│   └── test-mock-tr.js                     # CLI 测试脚本（走 HTTP API，非直接 require 后端模块）
├── docker/
│   └── init.sql                            # PostgreSQL 初始化 SQL（users/verification_results 遗留表 +
│                                            #   travel_rule_applicants/travel_rule_counterparty_profiles/
│                                            #   travel_rule_vasp_cache 三张 v2.3 新增表）
├── auth/
│   └── fireblocks_secret.key               # Fireblocks RSA 私钥（不入 Git）
├── react-app/                              # React 前端应用（独立 Vite 项目，不在本文档范围内）
├── docs/
│   ├── PRD.md                              # 产品需求文档（中文）
│   ├── PRD_EN.md                           # 产品需求文档（英文）
│   ├── INTEGRATION_GUIDE.md                # 本文档（中文）
│   └── INTEGRATION_GUIDE_EN.md             # 本文档（英文）
├── .env                                    # 环境变量（不入 Git）
├── docker-compose.yml                      # Docker 服务编排
├── Dockerfile                               # Node.js 应用镜像
└── package.json                             # NPM 依赖与脚本
```

---

*文档结束 — 如遇问题请联系开发团队或查阅 Sumsub / Fireblocks 官方文档*
