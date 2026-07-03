# 产品需求文档（PRD）

**项目名称**：Fireblocks × Sumsub Travel Rule 合规集成平台  
**文档版本**：v1.0  
**撰写日期**：2026-07-03  
**文档状态**：草稿（Draft）  
**文档所有人**：Richie Ruan

---

## 1. 背景与目标

### 1.1 业务背景

加密货币监管机构要求各虚拟资产服务提供商（VASP）在跨机构资产转账中披露发起方和受益方的身份信息，即 **Travel Rule（旅行规则，FATF R.16）**。现有流程中，Fireblocks 作为机构级数字资产托管平台负责链上交易执行，Sumsub 作为合规科技平台提供 KYC/KYT 及 Travel Rule 信息收集服务，二者目前缺乏自动化连接。

**核心痛点**：
- Fireblocks 完成交易后，合规团队需手动进入 Sumsub 后台发起 Travel Rule 流程，效率低且容易遗漏
- 用户需要手动打开 Sumsub SDK 链接完成信息确认，无法在交易发生时第一时间收到通知

### 1.2 产品目标

构建一个 **Webhook 驱动的自动化合规中间件**，实现：

| 目标 | 描述 |
|------|------|
| 自动触发 | Fireblocks 交易发生时，自动调用 Sumsub Travel Rule API |
| 用户通知 | 通过邮件将 Sumsub WebSDK 确认链接发送给相关用户 |
| 双环境支持 | 同一套代码支持 Sandbox 测试和 Production 生产环境切换 |
| 可观测性 | 提供 Webhook 日志面板和 API 调试工具，供开发和运维使用 |

### 1.3 成功指标（KPI）

- 交易发生后 Travel Rule 流程自动触发率 ≥ 99%
- 用户收到邮件时间 ≤ 交易创建后 30 秒
- Webhook 签名验证覆盖率 100%（杜绝伪造事件）

---

## 2. 用户角色与使用场景

### 2.1 用户角色

| 角色 | 描述 | 主要交互入口 |
|------|------|------------|
| **终端用户（End User）** | 进行加密货币出入金操作的客户 | 邮件中的 Travel Rule 确认链接 |
| **合规运营（Compliance Ops）** | 监控 Travel Rule 合规状态，处理异常案例 | Sumsub Cockpit 后台 |
| **开发工程师（Developer）** | 集成调试、测试 Webhook 和 API | API Tester、Test Cases 页面 |
| **系统管理员（Sysadmin）** | 部署、配置、监控系统运行状态 | Docker Compose、日志、健康检查端点 |

### 2.2 核心使用场景

#### 场景 A：出金交易（Outbound）—— 主流程

```
Fireblocks 执行出金交易
       ↓
POST /api/fireblocks/webhook（真实 Webhook）
       ↓
系统解析交易信息（金额、钱包地址、资产类型）
       ↓
        ┌────────────────┬──────────────────────┐
        │ 分支1           │ 分支2                 │
        │ 钱包已有 KYT 记录│ 新钱包，无 KYT 记录    │
        ↓                ↓                      │
直接 API 提交 TR      创建 Applicant            │
（applicantId 已知）   ↓                        │
                   生成 WebSDK Token            │
                       ↓                       │
                   发送邮件给用户                │
                   （含 SDK 确认链接）            │
                       ↓
                   用户点击链接 → 完成 Travel Rule 确认
```

#### 场景 B：入金交易（Inbound）

Fireblocks 收到外部转入时，系统识别为入金方向，向默认通知邮箱发送交易通知邮件（无需用户执行操作，仅作记录）。

#### 场景 C：手动触发测试

开发人员可通过 `/api/fireblocks/test/outbound` 和 `/api/fireblocks/test/inbound` 接口模拟 Webhook 事件，不依赖真实 Fireblocks 交易。

---

## 3. 功能需求

### 3.1 核心功能模块

#### F-01：Fireblocks Webhook 接收与验证

- 接收 Fireblocks 推送的 Webhook 事件（新格式 `eventType` 和旧格式 `type` 双兼容）
- 使用 RSA-SHA512 公钥验证 `fireblocks-signature` 签名头，拒绝无效请求
- 立即返回 HTTP 200，异步处理业务逻辑（避免 Fireblocks 因超时重发）
- 仅处理 `TRANSACTION_CREATED` / `transaction.created` 且 `operation=TRANSFER` 的事件

**端点**：`POST /api/fireblocks/webhook`

#### F-02：交易信息解析

- 从 Webhook `data` 字段提取：发送方钱包、接收方钱包、金额、资产类型、交易 ID
- 方向判断：外部地址 → 内部 Vault = 入金；内部 Vault → 外部地址 = 出金
- 钱包地址解析优先级：
  1. `data.sourceAddress` / `data.destinationAddress`（直接提供）
  2. 调用 Fireblocks REST API 查询 Vault 地址（需配置 `FIREBLOCKS_API_KEY`）
  3. `data.source.walletId` / `data.destination.walletId`（兜底）
- 用户邮箱提取：`customerRefId` 含 `@` 时作为邮箱，否则使用 `DEFAULT_NOTIFY_EMAIL`

#### F-03：Travel Rule 双分支处理

**分支1（直接提交）**  
- 触发条件：发送方钱包地址在 Sumsub KYT 已有记录
- 操作：调用 `POST /resources/kyt/txns` 直接提交 Travel Rule 记录
- 无需用户操作，合规记录自动创建

**分支2（WebSDK 引导）**  
- 触发条件：发送方钱包为新钱包，无已有 KYT 记录
- 操作：
  1. 查找或创建 Sumsub Applicant（`externalUserId` = Fireblocks userId）
  2. 调用 `POST /resources/tr/sdk/init` 生成 WebSDK Token
  3. 向用户邮箱发送包含 SDK 链接的通知邮件
- 用户需点击邮件链接，在 Sumsub WebSDK 中完成 Travel Rule 信息填写

#### F-04：Sumsub Webhook 接收

- 接收 Sumsub 推送的 Travel Rule 状态变更事件
- 使用 HMAC-SHA256 验证 `x-payload-digest` 签名
- 内存缓存最近 50 条事件，供前端轮询查看

**端点**：`POST /api/tr/webhook`

#### F-05：邮件通知

- 出金触发分支2时：发送含 WebSDK 确认链接的 HTML 邮件（链接有效期可配置，默认 1 小时）
- 入金发生时：发送交易通知邮件（告知有款项到账）
- 支持重发邮件：`POST /api/fireblocks/resend-email`
- 邮件服务通过 SMTP 连接（开发环境使用 Mailtrap 沙盒）

#### F-06：Sumsub API 代理

- 提供通用 API 代理端点，前端无需处理签名
- 支持 GET / POST / DELETE / PATCH 方法
- 自动根据请求参数中的 `env`（`sandbox` / `production`）选择不同凭证

**端点**：`POST /api/tr/proxy`

#### F-07：Travel Rule SDK 前端页面

- 嵌入 Sumsub WebSDK（通过 `<script>` 加载 `sns-websdk-builder.js`）
- 支持 URL 参数预填交易信息（`token`, `direction`, `amount`, `currencyCode` 等）
- 支持沙盒 / 生产环境切换
- 实时显示 Sumsub Webhook 事件日志（轮询 `/api/tr/webhook/recent`）

**页面**：`/travel-rule.html`

#### F-08：开发者工具

| 工具 | 路径 | 功能 |
|------|------|------|
| API 测试器 | `/api-tester.html` | 可视化调用所有后端 API，查看请求/响应 |
| 测试用例 | `/test-cases.html` | 预置测试场景，一键执行并验证结果 |
| 模拟出金 | `POST /api/fireblocks/test/outbound` | 构造出金 Webhook 触发完整流程 |
| 模拟入金 | `POST /api/fireblocks/test/inbound` | 构造入金 Webhook 触发通知邮件 |
| CLI 测试脚本 | `npm run test:mock` | 命令行一键测试，支持分支1/2 |

### 3.2 辅助功能

#### F-09：健康检查

`GET /health` 返回服务状态及 Sumsub 凭证配置状态。

#### F-10：元数据接口

`GET /api/tr/meta` 返回当前可用环境列表及各 Travel Rule Level 名称，供前端渲染环境选择器。

#### F-11：Applicant 管理

- 支持 Individual / Company 两种类型
- 查找已有 Applicant 后复用，避免重复创建
- 可在创建时指定 `levelName`（Travel Rule SDK 流程名称）

---

## 4. 非功能需求

| 类别 | 需求 |
|------|------|
| **安全性** | Fireblocks Webhook 签名验证（RSA-SHA512）；Sumsub Webhook 签名验证（HMAC-SHA256）；Fireblocks API 调用使用 RS256 JWT 鉴权 |
| **可靠性** | Webhook 立即返回 200 防止超时重发；内存事件缓存支持重发邮件 |
| **可扩展性** | 双环境（sandbox/production）凭证独立，无需停机切换 |
| **可观测性** | Morgan HTTP 日志；结构化 Console 日志（含模块前缀）；Webhook 事件历史面板 |
| **部署** | Docker Compose 一键部署；ngrok 自动内网穿透（开发环境） |
| **配置管理** | 所有敏感配置集中于 `.env` 文件，不写入代码 |

---

## 5. 技术架构

### 5.1 系统架构图

```
┌─────────────────────────────────────────────────────────────┐
│                     外部系统                                   │
│  Fireblocks Cloud ─────────────── Sumsub Cloud               │
│  (交易执行)          Webhook       (KYC/Travel Rule)           │
└──────────────┬──────────────────────────┬───────────────────┘
               │ Webhook Push              │ API Calls
               ▼                          ▼
┌─────────────────────────────────────────────────────────────┐
│                   本系统（Node.js Express）                    │
│                                                              │
│  POST /api/fireblocks/webhook                                │
│      ↓                                                       │
│  fireblocks.js（签名验证 → 解析事件）                           │
│      ↓                                                       │
│  tr.js service（分支1/2 业务逻辑）                              │
│      ↓                    ↓                                  │
│  Sumsub API          nodemailer                              │
│  (KYT/TR)            (邮件发送)                               │
│                                                              │
│  GET  /travel-rule.html（用户前端：WebSDK 嵌入）               │
│  POST /api/tr/proxy（API 代理）                               │
│  GET  /health（健康检查）                                      │
└───────────────────────────┬─────────────────────────────────┘
                            │ Docker Network
               ┌────────────┼────────────┐
               ▼            ▼            ▼
          PostgreSQL       Redis       ngrok
          (用户/记录)    (缓存/会话)  (公网穿透)
```

### 5.2 技术栈

| 层次 | 技术选型 |
|------|---------|
| 运行时 | Node.js 20 |
| Web 框架 | Express 4 |
| HTTP 客户端 | Axios |
| 邮件 | Nodemailer + Mailtrap（开发）/ SMTP（生产） |
| 数据库 | PostgreSQL 15（预留，当前未强依赖） |
| 缓存 | Redis 7（预留） |
| 容器化 | Docker + Docker Compose |
| 公网穿透 | ngrok（开发专用） |
| 前端 SDK | Sumsub Web SDK（CDN 加载） |

---

## 6. 数据模型

### 6.1 数据库表（PostgreSQL，预留）

**users 表**

| 字段 | 类型 | 说明 |
|------|------|------|
| id | SERIAL PK | 自增主键 |
| user_id | VARCHAR(255) UNIQUE | Sumsub externalUserId |
| email | VARCHAR(255) | 用户邮箱 |
| created_at | TIMESTAMP | 创建时间 |

**verification_results 表**

| 字段 | 类型 | 说明 |
|------|------|------|
| id | SERIAL PK | 自增主键 |
| user_id | VARCHAR(255) FK | 关联用户 |
| status | VARCHAR(50) | 审核状态 |
| review_result | TEXT | 详细结果 JSON |
| created_at | TIMESTAMP | 创建时间 |

### 6.2 内存数据结构

**fbWebhookStore**（最近 20 条 Fireblocks 事件）

```json
{
  "_receivedAt": "ISO8601 时间戳",
  "txnInfo": {
    "txnId": "交易 ID",
    "fromWallet": "发送方钱包地址",
    "toWallet": "接收方钱包地址",
    "amount": 1.5,
    "currencyCode": "ETH",
    "direction": "out | in",
    "userId": "Sumsub externalUserId",
    "userEmail": "用户邮箱"
  },
  "action": "direct_submit | websdk_created | inbound_notification | skipped",
  "applicantId": "Sumsub applicantId",
  "emailSent": true,
  "emailTo": "收件邮箱",
  "env": "sandbox | production",
  "source": "real | mock"
}
```

---

## 7. API 接口一览

### 7.1 Fireblocks 相关

| 方法 | 路径 | 描述 |
|------|------|------|
| POST | `/api/fireblocks/webhook` | 接收真实 Fireblocks Webhook |
| POST | `/api/fireblocks/test/outbound` | 模拟出金测试 |
| POST | `/api/fireblocks/test/inbound` | 模拟入金测试 |
| POST | `/api/fireblocks/resend-email` | 重发 TR 确认邮件 |
| GET | `/api/fireblocks/webhook/recent` | 获取最近 Webhook 事件 |

### 7.2 Travel Rule（Sumsub）相关

| 方法 | 路径 | 描述 |
|------|------|------|
| POST | `/api/tr/proxy` | 通用 Sumsub API 代理（后端签名） |
| GET | `/api/tr/meta` | 获取环境和 Level 元数据 |
| POST | `/api/tr/init/out` | 手动触发出金 TR SDK Token 生成 |
| POST | `/api/tr/init/in` | 手动触发入金 TR SDK Token 生成 |
| GET | `/api/tr/txns` | 查询 KYT 交易列表 |
| GET | `/api/tr/txns/:txnId` | 查询单条交易详情 |
| GET | `/api/tr/txns/:txnId/status` | 查询 TR 状态 |
| POST | `/api/tr/webhook` | 接收 Sumsub Webhook |
| GET | `/api/tr/webhook/recent` | 获取最近 Sumsub 事件 |

### 7.3 Sumsub（KYC，旧路由）

| 方法 | 路径 | 描述 |
|------|------|------|
| POST | `/api/sumsub/access-token` | 生成 KYC SDK AccessToken |
| GET | `/api/sumsub/applicant` | 按 userId 查询 Applicant |
| GET | `/api/sumsub/applicant/:id/status` | 查询文档验证状态 |
| GET | `/api/sumsub/applicant/:id/review` | 查询最新审核详情 |
| GET | `/api/ngrok-url` | 获取当前 ngrok 公网地址 |
| GET | `/health` | 服务健康检查 |

---

## 8. 环境配置需求

### 8.1 必须配置（Sandbox）

| 变量名 | 说明 |
|--------|------|
| `SUMSUB_APP_TOKEN` | Sumsub Sandbox App Token |
| `SUMSUB_SECRET_KEY` | Sumsub Sandbox Secret Key |
| `WEBHOOK_SECRET` | Sumsub Webhook HMAC 密钥 |
| `APP_BASE_URL` | 应用公网地址（ngrok URL 或正式域名） |

### 8.2 邮件通知配置

| 变量名 | 说明 |
|--------|------|
| `MAILTRAP_HOST` | SMTP 服务器地址 |
| `MAILTRAP_PORT` | SMTP 端口 |
| `MAILTRAP_USER` | SMTP 用户名 |
| `MAILTRAP_PASS` | SMTP 密码 |
| `DEFAULT_NOTIFY_EMAIL` | 默认通知收件人 |

### 8.3 Fireblocks 配置

| 变量名 | 说明 |
|--------|------|
| `FIREBLOCKS_API_KEY` | Fireblocks REST API Key |
| `auth/fireblocks_secret.key` | Fireblocks RSA 私钥文件（PEM 格式） |

### 8.4 生产环境额外配置

| 变量名 | 说明 |
|--------|------|
| `SUMSUB_APP_TOKEN_PRODUCTION` | Sumsub 生产 App Token |
| `SUMSUB_SECRET_KEY_PRODUCTION` | Sumsub 生产 Secret Key |
| `FIREBLOCKS_PUBLIC_KEY` | Fireblocks 生产环境 Webhook 公钥（替换沙盒内置公钥） |

---

## 9. 集成进正式环境的关键检查点

| 检查项 | 说明 |
|--------|------|
| Webhook 公钥替换 | 生产 Fireblocks 使用不同公钥，必须通过 `FIREBLOCKS_PUBLIC_KEY` 环境变量覆盖 `config.js` 中的沙盒默认公钥 |
| SMTP 服务替换 | 将 Mailtrap 替换为生产 SMTP（如 SendGrid、AWS SES） |
| ngrok 移除 | 生产环境使用真实域名，移除 ngrok 容器 |
| 数据库持久化 | 当前仅预留 PostgreSQL 表结构，如需持久化交易记录须完成业务代码集成 |
| Redis 集成 | 当前 Redis 已包含在 docker-compose 中但未使用，如需 Session 管理/分布式缓存可接入 |
| Travel Rule Level 确认 | 与 Sumsub 确认生产环境的 TR Level Name，通过 `TR_LEVEL_NAME` 配置 |
| SDK Token TTL | 默认 3600 秒（1 小时），根据业务需求通过 `TR_SDK_TTL_SECS` 调整 |

---

## 10. 风险与约束

| 风险 | 影响 | 缓解措施 |
|------|------|---------|
| Webhook 签名验证绕过 | 伪造交易事件触发合规流程 | RSA-SHA512 强制验证；生产环境禁止测试接口 |
| SDK Token 泄露 | 任何人可访问用户 TR 确认页面 | Token 有 TTL 自动过期；链接通过邮件单点发送 |
| 内存缓存丢失 | 服务重启导致 Webhook 历史消失 | 生产环境接入 PostgreSQL 持久化 |
| 邮箱未配置 | 出金 TR 邮件无法发送 | 系统打 warn 日志，流程继续；监控警报 |
| Fireblocks API 配额 | 钱包地址查询频率限制 | 本地缓存地址结果（当前每次重查，可优化） |

---

*文档结束 — 如有变更请更新版本号并注明修改内容*
