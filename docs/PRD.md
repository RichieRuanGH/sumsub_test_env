# 产品需求文档（PRD）

**项目名称**：Fireblocks × Sumsub Travel Rule 合规集成平台
**文档版本**：v2.2
**撰写日期**：2026-07-12
**文档状态**：草稿（Draft）
**文档所有人**：Richie Ruan

---

## 1. 背景与目标

### 1.1 业务背景

加密货币监管机构要求各虚拟资产服务提供商（VASP）在跨机构资产转账中披露发起方和受益方的身份信息，即 **Travel Rule（旅行规则，FATF R.16）**。现有流程中，Fireblocks 作为机构级数字资产托管平台负责链上交易执行，Sumsub 作为合规科技平台提供 KYC/KYT 及 Travel Rule 信息收集服务，二者目前缺乏自动化连接。

**核心痛点**：
- Fireblocks 完成交易后，合规团队需手动进入 Sumsub 后台发起 Travel Rule 流程，效率低且容易遗漏
- 用户需要手动打开 Sumsub SDK 链接完成信息确认，无法在交易发生时第一时间收到通知
- **入金交易缺乏合规拦截手段**：链上入金到账后，若对方 VASP 未随交易一同提供 Travel Rule 数据，资金已实际到账，合规团队却没有强制手段要求补充信息
- Applicant 创建时使用统一的 Level，未按个人/企业客户区分 KYC/KYB 尽职调查深度

### 1.2 产品目标

构建一个 **Webhook 驱动的自动化合规中间件**，实现：

| 目标 | 描述 |
|------|------|
| 自动触发 | Fireblocks 交易发生时，自动调用 Sumsub Travel Rule API |
| 用户通知 | 通过邮件将 Sumsub WebSDK 确认链接发送给相关用户 |
| **入金资产冻结** | 入金到账但 Travel Rule 信息缺失时，自动冻结该笔 Fireblocks 交易，待合规确认后再解冻 |
| **分类 KYC/KYB** | 按客户类型（个人 / 企业）自动匹配对应的尽职调查 Level |
| 双环境支持 | 同一套代码支持 Sandbox 测试和 Production 生产环境切换 |
| 可观测性 | 提供 Webhook 日志面板和 API 调试工具，供开发和运维使用 |

### 1.3 成功指标（KPI）

- 交易发生后 Travel Rule 流程自动触发率 ≥ 99%
- 用户收到邮件时间 ≤ 交易创建后 30 秒
- Webhook 签名验证覆盖率 100%（杜绝伪造事件）
- 入金交易在 Travel Rule 数据缺失时的冻结触发率 100%（不允许资金在合规确认前被转出）

---

## 2. 用户角色与使用场景

### 2.1 用户角色

| 角色 | 描述 | 主要交互入口 |
|------|------|------------|
| **终端用户（End User）** | 进行加密货币出入金操作的客户 | 邮件中的 Travel Rule / KYC 确认链接 |
| **合规运营（Compliance Ops）** | 监控 Travel Rule 合规状态，处理冻结/拒绝异常案例 | Sumsub Cockpit 后台、FB Webhook 事件面板 |
| **开发工程师（Developer）** | 集成调试、测试 Webhook 和 API | API Tester、Test Cases、Travel Rule 测试页面 |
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
直接 API 提交 TR      检查/创建 Applicant         │
（applicantId 已知）  （按个人/企业选 KYC Level）   │
                       ↓                        │
                   生成 WebSDK Token             │
                       ↓                        │
                   发送邮件给用户                 │
                   （含 SDK 确认链接）             │
                       ↓
                   用户点击链接 → 完成 Travel Rule 确认
```

#### 场景 B：入金交易（Inbound）—— After Deposit 合规拦截

```
Fireblocks 收到外部转入交易
       ↓
系统识别为入金方向（外部地址 → 我方 Vault）
       ↓
步骤1：查重
  paymentTxnId 可用 → 仅凭它查询 Sumsub 是否已有入金 TR 记录（最可靠的唯一标识）
  paymentTxnId 不可用 → 必须同时具备发送方钱包 + 受益人钱包 + 交易金额，
                        金额按 ±1 范围匹配；三者缺一律判定为未找到
       ↓ 无记录
步骤2a：尝试直接 API 创建（POST /resources/kyt/txns，type=travelRule, direction=in）
       ↓ 404（Dashboard 未启用规则包）
步骤2b：降级为 WebSDK 方式 — 检查/创建 Applicant + 生成入金 WebSDK Token
       ↓
步骤3：冻结该笔 Fireblocks 交易（POST /v1/transactions/{txId}/freeze）
       ↓
步骤4：发送邮件通知（如为 WebSDK 方式，附带确认链接）
       ↓
Sumsub 完成合规核查，推送 Webhook：
  applicantKytTxnApproved → 自动解冻交易
  applicantKytTxnRejected → 保持冻结，标记人工处理
```

#### 场景 C：Applicant 检查/创建（KYC/KYB）

```
输入 userId（Sumsub externalUserId）+ 客户类型（个人/企业）
       ↓
查找是否已有 Applicant
       ↓ 已存在                        ↓ 不存在
   直接复用                    按类型创建：
       │                       个人 → Level 1: OTC_MS 10.07.26
       │                       企业 → basic-kyb-level OTC
       └───────────────┬───────────────┘
                       ↓
            生成 KYC/KYB WebSDK AccessToken
                       ↓
            前端启动 WebSDK，完成身份/尽职调查验证
```

该 Applicant 记录随后被 Travel Rule 出金流程强制复用（通过显式传递 `applicantId`），确保 TR 确认使用的是同一条、填写了真实信息的 Applicant，不会出现被自动创建的空白/占位记录。

#### 场景 D：手动触发测试

- 开发人员可通过 `/api/fireblocks/test/outbound` 和 `/api/fireblocks/test/inbound` 接口模拟 Webhook 事件，不依赖真实 Fireblocks 交易
- 特殊测试金额 `0.014`：无论原始方向如何，检测到该金额时自动交换收发钱包并按入金处理，用于在不发起真实入金交易的情况下快速验证冻结流程

---

## 3. 功能需求

### 3.1 核心功能模块

#### F-01：Fireblocks Webhook 接收与验证

- 接收 Fireblocks 推送的 Webhook 事件（新格式 `eventType` 和旧格式 `type` 双兼容）
- 使用 RSA-SHA512 公钥验证 `fireblocks-signature` 签名头，拒绝无效请求
- 立即返回 HTTP 200，异步处理业务逻辑（避免 Fireblocks 因超时重发）
- 仅处理 `TRANSACTION_CREATED` / `transaction.created` 且 `operation=TRANSFER` 的事件

**端点**：`POST /api/fireblocks/webhook`

#### F-02：交易信息解析与方向判断

- 从 Webhook `data` 字段提取：发送方钱包、接收方钱包、金额、资产类型、交易 ID
- **方向判断依据 `source.type` / `destination.type`**：
  - `source.type` 为 `VAULT_ACCOUNT`（属于本工作区）→ 出金
  - `source.type` 为 `UNKNOWN` / `ONE_TIME_ADDRESS` / `EXTERNAL_WALLET` 等外部类型，且 `destination.type` 为 `VAULT_ACCOUNT` → 入金
- 钱包地址解析优先级：
  1. `data.sourceAddress` / `data.destinationAddress`（直接提供）
  2. 调用 Fireblocks REST API 查询 Vault 地址（需配置 `FIREBLOCKS_API_KEY`）
  3. `data.source.walletId` / `data.destination.walletId`（兜底）
- 用户邮箱提取：`customerRefId` 含 `@` 时作为邮箱，否则使用 `DEFAULT_NOTIFY_EMAIL`
- **测试专用**：金额精确等于 `0.014` 且原始方向非入金时，自动交换收发钱包并强制按入金处理，便于无需真实入金交易即可测试冻结流程

#### F-03：出金 Travel Rule 双分支处理

**分支1（直接提交）**
- 触发条件：发送方钱包地址在 Sumsub KYT 已有记录
- 操作：调用 `POST /resources/kyt/txns` 直接提交 Travel Rule 记录
- 无需用户操作，合规记录自动创建

**分支2（WebSDK 引导）**
- 触发条件：发送方钱包为新钱包，无已有 KYT 记录
- 操作：
  1. 检查/创建 Sumsub Applicant（`externalUserId` = Fireblocks userId，KYC/KYB Level 按客户类型自动选择，见 F-11）
  2. 调用 `POST /resources/tr/sdk/init` 生成 WebSDK Token
  3. 向用户邮箱发送包含 SDK 链接的通知邮件
- 用户需点击邮件链接，在 Sumsub WebSDK 中完成 Travel Rule 信息填写

#### F-04：入金 After Deposit 合规拦截 + 资产冻结（核心新增能力）

作为受益人 VASP，在收到链上入金但缺少随附的 Travel Rule 数据交换时，主动发起事后核查，并在核查完成前冻结资金：

1. **查重**：`findInboundTxn(paymentTxnId, beneficiaryWallet, env, { counterpartyWallet, amount })` 查询 Sumsub 是否已有入金 TR 记录，避免重复创建。查询策略（参照 Sumsub「Find specific TR transactions」文档）：
   - `paymentTxnId` 可用时，仅凭它作为最可靠的唯一标识查询（叠加固定的 `data.type=travelRule` / `data.info.direction=in` 条件），不再叠加钱包或金额条件
   - `paymentTxnId` 不可用时，必须同时具备发送方钱包（`data.counterparty.paymentMethod.accountId`）、受益人钱包（`data.applicant.paymentMethod.accountId`）和交易金额；金额使用范围查询（`data.info.amount__gte` / `__lte`），容差 **±1**，不做精确匹配。三者缺一律直接判定为「未找到」（宁可后续重复创建，也不能误判匹配到不相关的交易）
2. **提交**：
   - 优先尝试直接 API：`POST /resources/kyt/txns`（`type=travelRule`, `direction=in`），需 Sumsub Dashboard → Rules Library 中启用 Travel Rule 规则包
   - 若返回 404（规则包未启用），降级为 WebSDK 方式：检查/创建 Applicant 后调用 `POST /resources/tr/sdk/init`（`direction=in`）生成确认链接
3. **冻结**：仅当 TR 记录成功创建（直接提交或 WebSDK 均视为成功，`existing` 场景不冻结）时，调用 Fireblocks `POST /v1/transactions/{txId}/freeze` 冻结该笔入金交易
4. **通知**：向受益人邮箱发送通知邮件（WebSDK 方式附带确认链接）

**冻结/解冻状态跟踪**：
- 使用 `services/freeze-store.js` 内存 Map，双 key 存储（`sumsub_trTxnId` 与 `'app:' + applicantId` 均指向同一 entry），兼容直接 API 和 WebSDK 两种场景的后续状态回写
- Sumsub 推送 `applicantKytTxnApproved` → 自动调用 `POST /v1/transactions/{txId}/unfreeze` 解冻
- Sumsub 推送 `applicantKytTxnRejected` → 保持冻结，记录 `trRejectedAt`，标记需人工处理
- **重要限制**：Fireblocks 冻结 API 仅支持入金（inbound）交易；对出金交易调用会返回 HTTP 400（`code: 1434`），这与本功能仅用于入金场景的设计完全一致

#### F-05：Sumsub Webhook 接收

- 接收 Sumsub 推送的 Travel Rule / KYC 状态变更事件
- 使用 HMAC-SHA256 验证 `x-payload-digest` 签名
- 内存缓存最近 50 条事件，供前端轮询查看
- `applicantKytTxnApproved` / `applicantKytTxnRejected` 事件触发 F-04 中的冻结/解冻联动

**端点**：`POST /api/tr/webhook`

#### F-06：邮件通知

- 出金触发分支2 / 入金触发 WebSDK 降级时：发送含 WebSDK 确认链接的 HTML 邮件（链接有效期可配置，默认 1 小时）
- 入金无需 WebSDK（直接 API 成功）时：发送交易通知邮件（不含链接）
- 支持重发邮件：`POST /api/fireblocks/resend-email`（入金/出金均支持，按方向自动选择重新生成 token 的方式）
- 邮件服务通过 SMTP 连接（开发环境使用 Mailtrap 沙盒）

#### F-07：Sumsub API 代理

- 提供通用 API 代理端点，前端无需处理签名
- 支持 GET / POST / DELETE / PATCH 方法
- 自动根据请求参数中的 `env`（`sandbox` / `production`）选择不同凭证

**端点**：`POST /api/tr/proxy`

#### F-08：Travel Rule / KYC 前端页面

- 嵌入 Sumsub WebSDK（通过 `<script>` 加载 `sns-websdk-builder.js`）
- **Step 0：Applicant 检查/创建（KYC）**——个人/企业类型切换、按类型自动匹配 KYC/KYB Level、独立的 KYC WebSDK 启动入口。前端**强制要求**先完成 Step 0（且 `userId` 未变更）才能进入 Step 2 获取 Travel Rule SDK Token，否则弹窗拦截
- **Step 1-3：出金 Travel Rule** —— 强制复用 Step 0 确认的 Applicant（见 F-11），获取 TR SDK Token 后启动 Travel Rule WebSDK
- 支持沙盒 / 生产环境切换
- 实时显示 Sumsub / Fireblocks Webhook 事件日志（含冻结/解冻状态徽标）
- 纯静态 HTML + 原生 JS（无构建步骤），页面逻辑已从内联 `<script>` 抽离至 `public/js/*.js` 独立文件（页面结构与行为不变，仅代码组织方式调整，详见 Integration Guide 第 6 节）

**页面**：`/travel-rule.html`

#### F-09：开发者工具

| 工具 | 路径 | 功能 |
|------|------|------|
| API 测试器 | `/api-tester.html` | 可视化调用所有后端 API，查看请求/响应 |
| 测试用例 | `/test-cases.html` | 预置测试场景，一键执行并验证结果 |
| 模拟出金 | `POST /api/fireblocks/test/outbound` | 构造出金 Webhook 触发完整流程 |
| 模拟入金 | `POST /api/fireblocks/test/inbound` | 构造入金 Webhook 触发 After Deposit 流程 |
| 冻结记录恢复 | `POST /api/fireblocks/freeze/register` | 服务重启导致内存冻结记录丢失时，手动重新注册，便于后续解冻联动 |
| CLI 测试脚本 | `npm run test:mock` | 命令行一键测试，支持分支1/2 |

### 3.2 辅助功能

#### F-10：健康检查 / 元数据

- `GET /health` 返回服务状态及 Sumsub 凭证配置状态
- `GET /api/tr/meta` 返回当前可用环境列表及各 Travel Rule Level 名称，供前端渲染环境选择器

#### F-11：Applicant 分类 KYC/KYB 管理（核心新增能力）

- 支持 Individual / Company 两种类型，创建时按类型自动匹配 KYC/KYB Level：
  - Individual → `Level 1: OTC_MS 10.07.26`
  - Company → `basic-kyb-level OTC`
  （均可通过 `KYC_LEVEL_INDIVIDUAL` / `KYC_LEVEL_COMPANY` 环境变量覆盖，与 Travel Rule 使用的 `trLevelName` 完全独立、互不影响）
- 查找已有 Applicant（按 `externalUserId`）后复用，避免重复创建
- 独立的 KYC/KYB WebSDK AccessToken 生成端点：`POST /api/tr/kyc/access-token`
- **Applicant 绑定强制机制**：出金 Travel Rule 流程（`/api/tr/init/out`）可显式传入 Step 0 确认过的 `applicantId`，强制复用该记录而非按 `userId` 重新查找/创建，避免出现"以为用的是真实信息的 Applicant，实际却是另一条自动创建的记录"的分叉问题；后端未收到 `applicantId` 时仍会按 `userId` 自动查找/创建（供直接调用 API 的场景使用），但前端页面本身已通过 F-08 的门禁强制要求先完成 Step 0

---

## 4. 非功能需求

| 类别 | 需求 |
|------|------|
| **安全性** | Fireblocks Webhook 签名验证（RSA-SHA512）；Sumsub Webhook 签名验证（HMAC-SHA256）；Fireblocks API 调用使用 RS256 JWT 鉴权；Sumsub API 调用使用 HMAC-SHA256 签名，query 参数中的特殊字符（如 Level 名称里的括号）需额外做严格编码，避免签名校验因归一化差异而失败 |
| **可靠性** | Webhook 立即返回 200 防止超时重发；内存事件缓存支持重发邮件；冻结记录支持手动恢复接口，缓解服务重启导致的内存状态丢失；入金查重在关键字段缺失时保守判定为「未找到」，避免误判导致漏冻结 |
| **可扩展性** | 双环境（sandbox/production）凭证独立，无需停机切换 |
| **可观测性** | Morgan HTTP 日志；结构化 Console 日志（含模块前缀）；Webhook 事件历史面板（含冻结/解冻/TR拒绝状态徽标） |
| **部署** | Docker Compose 一键部署；ngrok 自动内网穿透（开发环境） |
| **配置管理** | 所有敏感配置集中于 `.env` 文件，不写入代码 |

---

## 5. 技术架构

### 5.1 系统架构图

```
┌─────────────────────────────────────────────────────────────┐
│                     外部系统                                   │
│  Fireblocks Cloud ─────────────── Sumsub Cloud               │
│  (交易执行/冻结/解冻)  Webhook       (KYC/KYB/Travel Rule)      │
└──────────────┬──────────────────────────┬───────────────────┘
               │ Webhook Push              │ API Calls / Webhook
               ▼                          ▼
┌─────────────────────────────────────────────────────────────┐
│              本系统（Node.js Express，分层架构）                │
│                                                              │
│  routes/（HTTP 层，只解析请求/组装响应）                        │
│    fireblocks-routes.js   tr-routes.js                       │
│      ↓                      ↓                                │
│  webhooks/（签名验证）                                         │
│    fireblocks-signature.js   sumsub-signature.js              │
│      ↓                      ↓                                │
│  services/（业务逻辑层，不依赖 Express，可被任何调用方直接复用）    │
│    fireblocks-transaction-service.js（出金分支1/2 + 入金 After  │
│      Deposit 编排）                                            │
│      ↓                ↓                ↓                      │
│    applicant-service.js  travel-rule-service.js  notification- │
│    （KYC/KYB Level）      （TR 出/入金业务）        service.js   │
│      ↓                ↓                ↓                      │
│    sumsub-client.js   fireblocks-client.js   freeze-store.js /│
│    （签名+请求）        （JWT+冻结/解冻）        fb/tr-event-log │
│      ↓                      ↓                                │
│  Sumsub API              nodemailer                            │
│                                                              │
│  GET  /travel-rule.html（用户前端：Step0 KYC + TR WebSDK，JS   │
│         已从内联脚本抽离至 public/js/*.js）                     │
│  POST /api/tr/proxy（API 代理）                               │
│  GET  /health（健康检查）                                      │
└───────────────────────────┬─────────────────────────────────┘
                            │ Docker Network
               ┌────────────┼────────────┐
               ▼            ▼            ▼
          PostgreSQL       Redis       ngrok
          (用户/记录)    (缓存/会话)  (公网穿透)
```

**分层依赖关系**（单向，无循环引用）：`routes/` → `webhooks/` + `services/*-service.js` → `services/sumsub-client.js` / `services/fireblocks-client.js`。详见 Integration Guide 第 3 节的完整模块说明与第 4 节"后台业务逻辑独立调用指南"。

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

**fbWebhookStore**（最近 20 条 Fireblocks 事件，`src/services/fb-event-log.js`）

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
  "action": "direct_submit | websdk_created | inbound_tr | skipped",
  "applicantId": "Sumsub applicantId",
  "trTxnId": "Sumsub Travel Rule 交易 ID（入金场景）",
  "trStatus": "existing | created | sdk_created | error | skipped_no_wallets",
  "frozen": true,
  "frozenAt": "ISO8601 冻结时间戳",
  "unfrozenAt": "ISO8601 解冻时间戳（如已解冻）",
  "trRejected": false,
  "trRejectedAt": "ISO8601 拒绝时间戳（如被拒绝）",
  "sdkToken": "WebSDK Token（如为 WebSDK 场景）",
  "emailSent": true,
  "emailTo": "收件邮箱",
  "env": "sandbox | production",
  "source": "real | mock"
}
```

**freezeStore**（冻结状态映射，`src/services/freeze-store.js`，进程内存 `Map`，重启即丢失）

```
key: sumsub_trTxnId  或  'app:' + sumsub_applicantId   （两个 key 可指向同一 entry 对象）
value: {
  fbTxnId:      "Fireblocks 交易 ID",
  direction:    "in",
  frozenAt:     "ISO8601",
  frozen:       true,
  unfrozenAt?:  "ISO8601",
  trRejectedAt?:"ISO8601"
}
```

---

## 7. API 接口一览

### 7.1 Fireblocks 相关

| 方法 | 路径 | 描述 |
|------|------|------|
| POST | `/api/fireblocks/webhook` | 接收真实 Fireblocks Webhook |
| POST | `/api/fireblocks/test/outbound` | 模拟出金测试 |
| POST | `/api/fireblocks/test/inbound` | 模拟入金测试（触发 After Deposit 流程） |
| POST | `/api/fireblocks/resend-email` | 重发 TR/KYC 确认邮件 |
| POST | `/api/fireblocks/freeze/register` | 手动恢复冻结记录（服务重启后使用） |
| GET | `/api/fireblocks/webhook/recent` | 获取最近 Webhook 事件 |

### 7.2 Travel Rule / KYC（Sumsub）相关

| 方法 | 路径 | 描述 |
|------|------|------|
| POST | `/api/tr/proxy` | 通用 Sumsub API 代理（后端签名） |
| GET | `/api/tr/meta` | 获取环境和 Level 元数据 |
| POST | `/api/tr/init/out` | 手动触发出金 TR SDK Token 生成（支持传入 `applicantId` 强制复用） |
| POST | `/api/tr/init/in` | 手动触发入金 TR SDK Token 生成 |
| **POST** | **`/api/tr/kyc/access-token`** | **检查/创建 Applicant，并生成 KYC/KYB WebSDK AccessToken（按客户类型自动选 Level）** |
| GET | `/api/tr/txns` | 查询 KYT 交易列表 |
| GET | `/api/tr/txns/:txnId` | 查询单条交易详情 |
| GET | `/api/tr/txns/:txnId/status` | 查询 TR 状态 |
| POST | `/api/tr/webhook` | 接收 Sumsub Webhook（TR 状态变更触发冻结/解冻联动） |
| GET | `/api/tr/webhook/recent` | 获取最近 Sumsub 事件 |

### 7.3 Sumsub（KYC，旧路由）

| 方法 | 路径 | 描述 |
|------|------|------|
| POST | `/api/sumsub/access-token` | 生成 KYC SDK AccessToken（单环境，遗留接口） |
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

### 8.2 Applicant KYC/KYB Level 配置

| 变量名 | 默认值 | 说明 |
|--------|--------|------|
| `KYC_LEVEL_INDIVIDUAL` | `Level 1: OTC_MS 10.07.26` | 个人客户 Applicant 创建时使用的 KYC Level |
| `KYC_LEVEL_COMPANY` | `basic-kyb-level OTC` | 企业客户 Applicant 创建时使用的 KYB Level |

### 8.3 邮件通知配置

| 变量名 | 说明 |
|--------|------|
| `MAILTRAP_HOST` | SMTP 服务器地址 |
| `MAILTRAP_PORT` | SMTP 端口 |
| `MAILTRAP_USER` | SMTP 用户名 |
| `MAILTRAP_PASS` | SMTP 密码 |
| `DEFAULT_NOTIFY_EMAIL` | 默认通知收件人 |

### 8.4 Fireblocks 配置

| 变量名 | 说明 |
|--------|------|
| `FIREBLOCKS_API_KEY` | Fireblocks REST API Key（同时用于钱包地址查询及冻结/解冻交易） |
| `auth/fireblocks_secret.key` | Fireblocks RSA 私钥文件（PEM 格式） |

### 8.5 生产环境额外配置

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
| **冻结状态持久化** | `services/freeze-store.js` 当前为纯内存 `Map`，服务重启即丢失冻结映射关系；生产环境上线前必须改造为落盘存储（如 SQLite/PostgreSQL/Redis），否则重启后已冻结交易将无法通过 Sumsub 后续 Webhook 自动解冻，需要人工介入 |
| Redis 集成 | 当前 Redis 已包含在 docker-compose 中但未使用，如需 Session 管理/分布式缓存可接入 |
| Travel Rule Level 确认 | 与 Sumsub 确认生产环境的 TR Level Name，通过 `TR_LEVEL_NAME` 配置 |
| **KYC/KYB Level 确认** | 与 Sumsub 确认生产环境实际生效的个人/企业 Level 名称，通过 `KYC_LEVEL_INDIVIDUAL` / `KYC_LEVEL_COMPANY` 配置（沙盒与生产的 Level 名称可能不同） |
| SDK Token TTL | 默认 3600 秒（1 小时），根据业务需求通过 `TR_SDK_TTL_SECS` 调整 |
| Sandbox Mock 证件功能确认关闭 | Sumsub Sandbox 的 WebSDK 证件采集步骤提供"生成测试证件"快捷按钮，会用固定假身份（如 `John Sandbox Mock-Doe`）覆盖审核结果，仅影响 Sandbox，生产环境不存在此功能，但沙盒测试时需注意区分 |
| **入金查重字段完整性** | `findInboundTxn` 在 `paymentTxnId` 缺失时依赖发送方钱包+受益人钱包+金额三者齐全才会查重，任何一项缺失都会保守跳过查重（视为未找到）。生产环境应确保 Fireblocks Webhook 稳定提供交易 ID 与双向钱包地址，减少因信息缺失导致的重复创建 |

---

## 10. 风险与约束

| 风险 | 影响 | 缓解措施 |
|------|------|---------|
| Webhook 签名验证绕过 | 伪造交易事件触发合规流程 | RSA-SHA512 / HMAC-SHA256 强制验证；生产环境禁止测试接口 |
| SDK Token 泄露 | 任何人可访问用户 TR/KYC 确认页面 | Token 有 TTL 自动过期；链接通过邮件单点发送 |
| **内存冻结状态丢失** | 服务重启导致 `freezeStore` 清空，已冻结交易无法被后续 Sumsub Webhook 自动解冻 | 提供 `POST /api/fireblocks/freeze/register` 手动恢复接口作为临时缓解；生产上线前必须落盘持久化（见第 9 节） |
| 内存事件缓存丢失 | 服务重启导致 Webhook 历史消失 | 生产环境接入 PostgreSQL 持久化 |
| 邮箱未配置 | 出金/入金 TR 邮件无法发送 | 系统打 warn 日志，流程继续；监控警报 |
| Fireblocks API 配额 | 钱包地址查询、冻结/解冻调用频率限制 | 本地缓存地址结果（当前每次重查，可优化） |
| **Sumsub 查询参数签名不匹配** | Level 名称等含括号 `()` 的字符串在 URL 编码时可能与服务端签名校验的归一化结果不一致，导致 `401 app-token-signature-mismatch` | 已在 `services/sumsub-client.js` 中实现 `strictEncode()`，对 `( ) ! * '` 等字符做严格百分号编码，与 Sumsub 侧归一化结果保持一致 |
| **Sandbox Mock 证件覆盖真实信息** | 测试人员在 WebSDK 证件采集步骤误用"生成测试证件"功能，导致审核结果显示的姓名与 Applicant 创建时传入的 `info` 不一致 | 使用真实/自制证件图片手动上传测试；或通过 API 直接提交证件图片，避免触发 Sandbox 快捷 Mock |
| **入金查重误判/漏判** | 缺少 `paymentTxnId` 时若仅按单一钱包地址查询，可能匹配到无关交易导致漏冻结；反之查重条件缺失过多又可能导致重复创建 | `findInboundTxn` 已改为：`paymentTxnId` 可用时单独判定，不可用时要求发送方钱包+受益人钱包+金额（±1）三者齐全，缺一律保守判定为未找到 |

---

*文档结束 — 如有变更请更新版本号并注明修改内容*
