# 产品需求文档（PRD）

**项目名称**：Fireblocks × Sumsub Travel Rule 合规集成平台
**文档版本**：v2.3
**撰写日期**：2026-07-13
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
检查/创建发送方 Applicant（分支1/2 共用，身份信息直接来自 Sumsub 返回值）
       ↓
查询"发送方 Applicant + 受益人钱包"是否已有已持久化的受益人身份/VASP 档案
       ↓
        ┌──────────────────────┬──────────────────────────┐
        │ 分支1（全自动）        │ 分支2（WebSDK 收集）        │
        │ 已有受益人档案         │ 无已知受益人档案            │
        ↓                      ↓                          │
跳过 SDK，直接提交完整 TR      生成 WebSDK Token            │
（含发送方+受益人身份、VASP）  （按个人/企业选 KYC Level）    │
        ↓                      ↓                          │
登记待回传链上哈希条目         发送邮件给用户（含 SDK 链接）  │
                               ↓                          │
                        用户点击链接 → 完成 Travel Rule 确认 │
                               ↓                          │
                    Sumsub 审核通过 → 自动捕获本次收集到的
                    受益人身份 + 对方 VASP，写入数据库
                    （下次同一发送方/受益人组合出金将命中分支1）
       ↓（分支1/2 共用）
出金交易链上确认完成 → 将链上交易哈希回传更新到 Sumsub 对应记录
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

#### F-03：出金 Travel Rule 双分支处理

**分支1（全自动直接提交，v2.3 重新设计）**
- 触发条件：本系统已针对"发送方 Applicant + 受益人钱包"这一对关系持久化过受益人身份信息和对方 VASP `internalId`（见 F-13）——本质上是发送方与该受益人此前已经通过分支2完整走过一次 Travel Rule 流程
- 操作：跳过 SDK，调用 `POST /resources/applicants/{applicantId}/kyt/txns/-/data` 直接提交包含发送方（自身 Applicant 身份，无需额外查库）与受益人（已持久化的身份+VASP）完整信息的 Travel Rule 记录
- 无需用户操作，合规记录自动创建；提交成功后登记待回传链上哈希的条目（见 F-12）
- **v2.3 变更说明**：v2.2 及更早版本的分支1按"发送方钱包地址是否在 Sumsub KYT 已有记录"判断、直接提交扁平请求体到 `POST /resources/kyt/txns`——该逻辑与 Sumsub 官方全自动方案的触发条件、提交端点、请求体结构均不一致，已在 v2.3 中完全废弃并替换为上述新逻辑

**分支2（WebSDK 引导）**
- 触发条件：本系统尚未持久化过该"发送方 Applicant + 受益人钱包"组合的身份档案（含首次出金、或受益人为新钱包的场景）
- 操作：
  1. 检查/创建 Sumsub Applicant（`externalUserId` = Fireblocks userId，KYC/KYB Level 按客户类型自动选择，见 F-11）
  2. 调用 `POST /resources/tr/sdk/init` 生成 WebSDK Token
  3. 向用户邮箱发送包含 SDK 链接的通知邮件
  4. 登记待捕获受益人档案的条目（见 F-13），等待 Sumsub 审核通过后自动持久化，供下次同一组合命中分支1
- 用户需点击邮件链接，在 Sumsub WebSDK 中完成 Travel Rule 信息填写

#### F-04：入金 After Deposit 合规拦截 + 资产冻结（核心新增能力）

作为受益人 VASP，在收到链上入金但缺少随附的 Travel Rule 数据交换时，主动发起事后核查，并在核查完成前冻结资金：

1. **查重**：`findInboundTxn(paymentTxnId, beneficiaryWallet, env, { counterpartyWallet, amount })` 查询 Sumsub 是否已有入金 TR 记录，避免重复创建。查询策略（参照 Sumsub「Find specific TR transactions」文档）：
   - `paymentTxnId` 可用时，仅凭它作为最可靠的唯一标识查询（叠加固定的 `data.type=travelRule` / `data.info.direction=in` 条件），不再叠加钱包或金额条件
   - `paymentTxnId` 不可用时，必须同时具备发送方钱包（`data.counterparty.paymentMethod.accountId`）、受益人钱包（`data.applicant.paymentMethod.accountId`）和交易金额；金额使用范围查询（`data.info.amount__gte` / `__lte`），容差 **±1**，不做精确匹配。三者缺一律直接判定为「未找到」（宁可后续重复创建，也不能误判匹配到不相关的交易）
2. **提交**：
   - 优先尝试直接 API：`POST /resources/applicants/{applicantId}/kyt/txns/-/data`（`type=travelRule`, `direction=in`，与出金分支1同一个 Submit Transaction 接口，需先解析/创建 Applicant 拿到 applicantId）；`info.paymentTxnId`（链上哈希）为必填字段，缺失直接跳过此路径
   - **2026-08-08 修正**：此前文档误记为裸端点 `POST /resources/kyt/txns` + "需 Dashboard 启用规则包才能用"，实测该说法有误——真正原因是端点/请求体格式本身与官方文档（[After Deposit: Create Incoming Data Exchange](https://docs.sumsub.com/docs/after-deposit-create-incoming-data-exchange)）不符（裸端点是 v2.2 就已判定错误、v2.3 出金分支1已废弃替换的旧格式），已修复为上述正确格式，用真实沙盒账号验证成功创建记录，不需要联系 Sumsub 开通任何权限
   - 若直接 API 因其它原因失败（如缺少链上哈希、KYB 未过等），降级为 WebSDK 方式：检查/创建 Applicant 后调用 `POST /resources/tr/sdk/init`（`direction=in`）生成确认链接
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
- **KYC Applicant 持久化**：本系统自己新创建的 Applicant，在收到 Sumsub `applicantCreated` 确认创建 + `applicantReviewed` 审核通过（`reviewAnswer=GREEN`）两个 Webhook 后，自动写入 `travel_rule_applicants` 表，供 `GET /api/tr/applicants` 查询已批准 Applicant 列表（前端下拉框选择发送方/受益人）；数据库未配置或写入失败均静默降级，不影响 Applicant 创建本身

#### F-12：出金交易链上哈希回传（v2.3 新增）

链上交易确认完成后，把区块链交易哈希回传更新到对应的 Sumsub Travel Rule 记录，闭合"提交 TR → 用户完成确认 → 链上执行 → 哈希回传"的完整合规闭环：

- 出金分支1/2 提交成功后，登记一条待回传条目（分支1此时 Sumsub 记录 ID 已知；分支2需等待 `applicantKytTxnCreated` Webhook 补全）
- Fireblocks 推送 `TRANSACTION_STATUS_UPDATED`（`status=COMPLETED`）事件后，取出链上哈希，调用 `PATCH /resources/kyt/txns/{kytTxnId}/data` 回传
- 两个异步条件（Sumsub 记录 ID 已知 + 链上哈希已知）都满足才会触发回传；纯内存映射，服务重启后需人工通过 `POST /api/tr/proxy` 手动补齐
- **已知限制**：该 PATCH 接口在当前沙盒账号上对已存在的记录仍返回 404，怀疑需要 Sumsub 后台针对账号单独开启，生产上线前需与 Sumsub 客户成功团队确认

#### F-13：出金受益人档案自动捕获（支撑 F-03 分支1，v2.3 新增）

分支2 WebSDK 流程本就会收集受益人（对方）身份信息和对方 VASP 信息，但过去从未持久化、每次出金都要重新走一遍 SDK。v2.3 新增自动捕获机制：

- 分支2提交后登记待捕获条目（关联发送方 Applicant、受益人钱包）
- Sumsub 推送 `applicantKytTxnCreated` → 补全 Sumsub 记录 ID
- Sumsub 推送 `applicantKytTxnApproved`（审核通过）→ 拉取完整 Travel Rule 记录，提取受益人身份（姓名/公司名）与对方 VASP `internalId`，写入 `travel_rule_counterparty_profiles` 表
- 下次同一"发送方 Applicant + 受益人钱包"组合再次出金时，F-03 分支1 会命中该档案，跳过 SDK 直接提交
- 数据库不可用、KYT 记录缺少受益人字段、写入失败均静默降级，不影响冻结/解冻联动等并行处理的 Webhook 逻辑

#### F-14：钱包地址白名单管理（v2.3 新增，独立能力）

对接 Sumsub Wallet Address Book，支持批量导入钱包地址并关联到已存在的 Applicant，用于入站 Travel Rule 数据传输自动化：

- `POST /api/wallet/import`：批量导入钱包地址到白名单（单批最多 10,000 条，支持明文地址或 SHA-256 哈希两种方式）
- `POST /api/wallet/applicants/:applicantId/link`：将钱包地址关联到指定 Applicant
- 前置条件（均需在 Sumsub Dashboard 配置）：账号需注册为 VASP；关联完成后需在 Travel Rule Settings 中启用 Automated Wallet Ownership and Applicant Data Confirmation
- 该功能与现有 Travel Rule / KYC / Fireblocks 业务流程完全解耦，暂无自动调用方，供后续按需接入

#### F-15：VASP 目录本地缓存（v2.3 新增，独立工具）

本地缓存 Sumsub VASP 目录（`travel_rule_vasp_cache` 表），供未来人工/前端选择对方 VASP 时使用：

- `POST /api/tr/vasps/refresh`：分页拉取 Sumsub 全量 VASP 列表并刷新本地缓存
- `GET /api/tr/vasps`：按名称模糊查询本地缓存
- **非核心依赖**：F-13 自动捕获的对方 VASP `internalId` 直接来自已完成的 KYT 记录，不依赖这张缓存表

#### F-16：出金 Travel Rule 自动化 · 场景1（本公司客户 → 外公司客户，v2.4 新增）

四个规划中的出金自动化场景的第一个：本公司的企业客户身份（KYB）与 Fireblocks Vault 归属关系提前手动登记，
Fireblocks 出金 webhook 到达时按 Workspace + Vault Account / 地址自动识别发送方，尽量全自动完成 Travel Rule
提交，不依赖 F-02 的动态 `customerRefId` 推导。命中登记客户后本场景全权接管这笔交易，未命中则完全不受影响，
回退到 F-03 现有的通用分支1/2 流程。

- **客户登记**：`POST /api/company-clients` 手动录入 KYB 字段（`type=company`/`nameType`/`fullName`/`fullNameEn`/`address.country`/`ceo`/`residenceCountry`），调用 Sumsub 创建企业 Applicant 并记录 `applicantId`
- **Vault/Payment 绑定**：`POST /api/company-clients/:id/vaults` 把客户在 Fireblocks 的 Vault Account / 地址绑定到本地登记表，并调用 Sumsub `POST /resources/applicants/{id}/payments`（复用 F-14 的 `linkWalletToApplicant`）关联到该客户的 Applicant
- **自动匹配与提交**：出金 webhook 到达时，按 `(workspaceId, vaultAccountId)` 优先、`(workspaceId, address)` 兜底匹配已登记客户；命中且 KYB 已通过审核时：
  - 已有受益人档案（F-13）→ 直接调用 Sumsub existing-applicant API 全自动提交，跳过 SDK
  - 无受益人档案 → 复用 F-03 分支2 的 WebSDK 兜底逻辑，链接发到该客户的 `notify_email`
  - KYB 尚未通过审核 → 暂缓提交，登记为 `matched_kyb_pending`，不冻结不报错，等待下次交易重试
- **结果通知**：Sumsub 回传 `applicantKytTxnApproved`/`applicantKytTxnRejected` 后，按该客户的 `notify_email`（逐客户独立配置，不复用全局 `DEFAULT_NOTIFY_EMAIL`）发送结果通知邮件
- **监控面板**：`travel-rule.html` 新增「🏢 公司出金自动化」Tab，含客户管理、Vault/Payment 绑定、自动化事件监控（`travel_rule_automation_events` 表，`scenario` 字段为后续三个场景预留）三个子面板

#### F-17：出金 Unhosted Wallet 钱包所有权验证（v2.4 新增）

出金 Travel Rule 提交后，Sumsub 自动执行 VASP Attribution；未识别到对手方 VASP 时判定为 Unhosted Wallet，交易转入 `applicantKytOnHold`，需生成外部 WebSDK 验证链接发给发送方证明其对收款钱包的所有权（[官方流程](https://docs.sumsub.com/docs/unhosted-wallet-verification)）。已用真实沙盒账号验证全流程（`docs/INTEGRATION_GUIDE.md` 3.22 节记录了完整请求/响应示例）。

- **检测**：收到 `applicantKytOnHold` 后取 `GET /resources/kyt/txns/{id}/one`，按 `direction=out` 且 `typedTags` 含 "Unhosted Wallet"（或 `counterparty.paymentMethod.type === 'unhostedWallet'`）判定是否属于本场景，其余 on-hold 原因（如 F-04 入金预检交叉核对）由既有处理器并列处理，互不干扰
- **生成验证链接**：取 `scoringResult.applicantActions[].applicantActionId` → `GET /resources/applicantActions/{actionId}/one` 拿到 `review.levelName` → `POST /resources/sdkIntegrations/levels/{levelName}/websdkLink` 生成外部链接；action 已 `reviewStatus=completed`（同一钱包此前已验证过，Sumsub 会缓存结果）时跳过，不重复发送
- **收件人解析**：复用已有持久化查询而非新建表——优先查 F-16 的 `travel_rule_automation_events`（公司出金自动化场景）取 `notify_email`，查不到则回退查 `travel_rule_fireblocks_transactions`（F-02 通用分支1/2 场景，按 `tr_txn_id` 反查 `user_email`）
- **顺带修复**：为使上一条回退查询生效，修复了通用分支1（`direct_submit`）返回值缺失顶层 `trTxnId` 导致落库时 `tr_txn_id` 恒为空的问题；并在分支2 `applicantKytTxnCreated` 回调里补上此前遗漏的 `tr_txn_id` 回填
- **结果闭环**：验证通过/拒绝仍以 `applicantKytTxnApproved`/`applicantKytTxnRejected` 收尾，复用 F-16 已有的 `handleKytOutcome`（结果通知邮件）与 `freeze-coordinator-service.js`，未新增结果处理逻辑；命中 F-16 场景时额外把 `tr_outcome` 推进为 `on_hold`，监控面板已有的徽标无需改动即可展示

#### F-18：交易对手地址簿（v2.4 新增）

手动维护常用交易对手的身份信息、钱包地址、所属 Fireblocks Workspace、关联本公司客户，供出/入金各手动表单下拉选择、自动填充，避免每次重复手动录入。与 F-13 自动捕获写入的 `travel_rule_counterparty_profiles`（分支1全自动提交的合规判断依据）是两张不同用途的表：本表面向人工维护，服务表单填写体验，不参与任何自动化合规判断。

- **数据表**：`travel_rule_counterparty_directory`（独立 SQL 文件 `docker/init_counterparty_directory.sql`，`company_client_id` 外键关联 F-16 的 `travel_rule_company_clients`）
- **管理面板**：`travel-rule.html` 新增「📇 交易对手地址簿」Tab，含录入表单（类型/身份信息/钱包地址/币种/链/VASP ID/所属 Workspace/关联本公司客户/备注）+ 列表查询/删除
- **表单联动**（核心价值所在）：
  - 出金 Step1：新增"从地址簿选择接收方"下拉，自动填充 `counterpartyWalletAddress`（及币种/链）
  - Direct-submit 直接提交：新增两个下拉——"从本公司客户选择发送方"（复用 F-16 已有的 `/api/company-clients` 接口，自动填充 Applicant 全部字段 + 关联的 Vault 钱包地址）、"从地址簿选择受益人"（自动填充 Counterparty 全部字段，含 VASP internalId），均会联动更新场景类型（`ds-scenario`）
  - 入金检查 Step B：新增"从地址簿选择发送方"下拉，自动填充 `fromWallet`
- 已用真实沙盒账号验证：从地址簿/本公司客户选取数据拼装的 Direct-submit 请求可被 Sumsub 正常接受并生成 Travel Rule 记录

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
│    fireblocks-routes.js   tr-routes.js   wallet-routes.js     │
│      ↓                      ↓                ↓                │
│  webhooks/（签名验证）                                         │
│    fireblocks-signature.js   sumsub-signature.js              │
│      ↓                      ↓                                │
│  services/（业务逻辑层，不依赖 Express，可被任何调用方直接复用）    │
│    fireblocks-transaction-service.js（出金分支1全自动/分支2 +   │
│      入金 After Deposit 编排）                                  │
│      ↓                ↓                ↓                      │
│    applicant-service.js  travel-rule-service.js  notification- │
│    （KYC/KYB Level）      （TR 出/入金 + 哈希回传） service.js   │
│      ↓                ↓                ↓                      │
│    sumsub-client.js   fireblocks-client.js   freeze-store.js /│
│    （签名+请求）        （JWT+冻结/解冻）        fb/tr-event-log │
│      ↓                                                       │
│    counterparty-profile-*.js / tr-hash-sync-*.js / applicant- │
│    -persistence-service.js / vasp-directory-service.js         │
│    （db-client.js → PostgreSQL，未配置时优雅降级）               │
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
      (KYC/受益人档案/     (缓存/会话)  (公网穿透)
       VASP缓存，已接入)
```

**分层依赖关系**（单向，无循环引用）：`routes/` → `webhooks/` + `services/*-service.js` → `services/sumsub-client.js` / `services/fireblocks-client.js` / `services/db-client.js`。详见 Integration Guide 第 3 节的完整模块说明与第 4 节"后台业务逻辑独立调用指南"。

### 5.2 技术栈

| 层次 | 技术选型 |
|------|---------|
| 运行时 | Node.js 20 |
| Web 框架 | Express 4 |
| HTTP 客户端 | Axios |
| 邮件 | Nodemailer + Mailtrap（开发）/ SMTP（生产） |
| 数据库 | PostgreSQL 15（已接入 KYC Applicant / 出金受益人档案 / VASP 缓存三张表，均为可选依赖，未配置时优雅降级；Webhook 事件历史仍为内存缓存，未持久化） |
| 缓存 | Redis 7（预留） |
| 容器化 | Docker + Docker Compose |
| 公网穿透 | ngrok（开发专用） |
| 前端 SDK | Sumsub Web SDK（CDN 加载） |

---

## 6. 数据模型

### 6.1 数据库表（PostgreSQL）

**users 表、verification_results 表**（早期遗留表，当前未被 Travel Rule 业务流程使用）

| 字段 | 类型 | 说明 |
|------|------|------|
| id | SERIAL PK | 自增主键 |
| user_id | VARCHAR(255) UNIQUE | Sumsub externalUserId |
| email | VARCHAR(255) | 用户邮箱 |
| created_at | TIMESTAMP | 创建时间 |

| 字段 | 类型 | 说明 |
|------|------|------|
| id | SERIAL PK | 自增主键 |
| user_id | VARCHAR(255) FK | 关联用户 |
| status | VARCHAR(50) | 审核状态 |
| review_result | TEXT | 详细结果 JSON |
| created_at | TIMESTAMP | 创建时间 |

**travel_rule_applicants 表**（v2.3 新增，对应 F-11 KYC Applicant 持久化；仅在 `applicantCreated` + `applicantReviewed`（GREEN）两个 Webhook 都确认后才写入）

| 字段 | 类型 | 说明 |
|------|------|------|
| id | SERIAL PK | 自增主键 |
| sumsub_applicant_id | VARCHAR(64) UNIQUE | Sumsub Applicant ID |
| external_user_id | VARCHAR(255) | 本系统 userId |
| applicant_type | VARCHAR(20) | `individual` \| `company` |
| level_name | VARCHAR(255) | 创建时使用的 KYC/KYB Level |
| env | VARCHAR(20) | `sandbox` \| `production` |
| info | JSONB | firstName/lastName/companyName/country 等 |
| review_status | VARCHAR(20) | 默认 `approved` |
| approved_at | TIMESTAMP | 审核通过时间 |

**travel_rule_counterparty_profiles 表**（v2.3 新增，对应 F-13 出金受益人档案自动捕获，是 F-03 分支1全自动提交的核心依据）

| 字段 | 类型 | 说明 |
|------|------|------|
| id | SERIAL PK | 自增主键 |
| applicant_id | VARCHAR(64) | 发送方（我方客户）Sumsub Applicant ID |
| sender_wallet_address | VARCHAR(255) | 发送方钱包 |
| counterparty_wallet_address | VARCHAR(255) | 受益人钱包（与 applicant_id 联合唯一） |
| counterparty_type | VARCHAR(20) | `individual` \| `company` |
| counterparty_info | JSONB | 受益人 firstName/lastName 或 companyName |
| counterparty_vasp_internal_id | VARCHAR(64) | 对方 VASP internalId（从已完成的 KYT 记录捕获） |
| currency_code / crypto_chain | VARCHAR(20) | 币种/链 |
| env | VARCHAR(20) | `sandbox` \| `production` |

**travel_rule_vasp_cache 表**（v2.3 新增，对应 F-15，独立工具，非核心提交流程依赖）

| 字段 | 类型 | 说明 |
|------|------|------|
| internal_id | VARCHAR(64) PK | VASP internalId |
| name | VARCHAR(255) | VASP 名称 |
| raw | JSONB | Sumsub 原始返回数据 |
| synced_at | TIMESTAMP | 最近同步时间 |

以上三张新表均遵循同一条"fail-open"约定：数据库未配置（`DATABASE_URL` 为空）或查询/写入失败时，一律静默降级（返回空结果/跳过写入），绝不阻塞 Sumsub/Fireblocks Webhook 主流程或影响交易本身的合规提交结果。

**travel_rule_company_clients / travel_rule_company_client_vaults / travel_rule_automation_events 三张表**（v2.4 新增，对应 F-16，独立 SQL 文件 `docker/init_company_outbound.sql`，不与主 `init.sql` 混合）

| 表 | 关键字段 | 说明 |
|------|------|------|
| `travel_rule_company_clients` | `external_user_id`（唯一）、`fireblocks_workspace_id`、`sumsub_applicant_id`、`company_info` JSONB、`notify_email`、`kyb_status`（`pending`\|`approved`\|`rejected`）、`status`（`draft`\|`applicant_created`\|`active`\|`disabled`）、`env` | 本公司客户登记表 |
| `travel_rule_company_client_vaults` | `company_client_id` FK、`fireblocks_vault_account_id`、`address`、`asset_id` | 客户 ↔ Fireblocks Vault/地址绑定，一个客户可绑定多条 |
| `travel_rule_automation_events` | `scenario`（本次固定 `company_out_company`，为后续场景预留）、`fb_txn_id`、`company_client_id` FK、`match_status`、`tr_txn_id`、`tr_outcome`、`email_sent`/`email_to` | 自动化流程监控日志，新监控面板的唯一数据源 |

同样遵循"fail-open"约定：`fireblocks-transaction-service.js` 主流程侧的读取（客户匹配）失败一律静默降级为"未匹配"，回退现有分支1/2；管理侧的增删改（`company-client-routes.js`）失败则正常返回 5xx，由前端管理面板展示错误。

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

**trHashSyncStore / counterpartyCaptureStore**（v2.3 新增，分别对应 F-12 链上哈希回传、F-13 受益人档案捕获，`src/services/tr-hash-sync-store.js` / `counterparty-profile-capture-store.js`，均为进程内存 `Map`，重启即丢失）

```
key: Fireblocks 交易 ID（fbTxnId）
value（哈希回传）: { fbTxnId, applicantId, env, kytTxnId: string|null, txnHash: string|null }
value（档案捕获）: { fbTxnId, applicantId, senderWallet, counterpartyWallet,
                     currencyCode, cryptoChain, env, kytTxnId: string|null }
```
两组映射表都是"两个异步条件都满足后触发一次性动作、随即清除"的同一种模式（与 freezeStore 的思路一致），只是关联字段和触发动作不同；`applicantKytTxnCreated` Webhook 到达时，两者都需要按 `applicantId` 查找待补全条目，这段查找逻辑被抽成了共享工具函数（`pending-store-utils.js`）避免重复实现。

**applicantReviewStore**（v2.3 新增，对应 F-11 KYC Applicant 持久化，`src/services/applicant-review-store.js`，进程内存 `Map`，重启即丢失）

```
key: sumsubApplicantId
value: { externalUserId, type, info, levelName, env, createdConfirmed: bool, approved: bool }
```

---

## 7. API 接口一览

以下每张表格均新增"文件"列，标注实现该端点的路由文件（均位于 `src/` 下）；各端点背后调用的 `services/*` 模块职责详见 Integration Guide 第 3 节。

### 7.1 Fireblocks 相关

| 方法 | 路径 | 描述 | 文件 |
|------|------|------|------|
| POST | `/api/fireblocks/webhook` | 接收真实 Fireblocks Webhook | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/test/outbound` | 模拟出金测试 | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/test/inbound` | 模拟入金测试（触发 After Deposit 流程） | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/resend-email` | 重发 TR/KYC 确认邮件 | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/freeze/register` | 手动恢复冻结记录（服务重启后使用） | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/webhook/recent` | 获取最近 Webhook 事件 | `routes/fireblocks-routes.js` |

### 7.2 Travel Rule / KYC（Sumsub）相关

| 方法 | 路径 | 描述 | 文件 |
|------|------|------|------|
| POST | `/api/tr/proxy` | 通用 Sumsub API 代理（后端签名） | `routes/tr-routes.js` |
| GET | `/api/tr/meta` | 获取环境和 Level 元数据 | `routes/tr-routes.js` |
| POST | `/api/tr/init/out` | 手动触发出金 TR SDK Token 生成（支持传入 `applicantId` 强制复用） | `routes/tr-routes.js` |
| POST | `/api/tr/init/in` | 手动触发入金 TR SDK Token 生成 | `routes/tr-routes.js` |
| **POST** | **`/api/tr/kyc/access-token`** | **检查/创建 Applicant，并生成 KYC/KYB WebSDK AccessToken（按客户类型自动选 Level）** | `routes/tr-routes.js` |
| GET | `/api/tr/txns` | 查询 KYT 交易列表 | `routes/tr-routes.js` |
| GET | `/api/tr/txns/:txnId` | 查询单条交易详情 | `routes/tr-routes.js` |
| GET | `/api/tr/txns/:txnId/status` | 查询 TR 状态 | `routes/tr-routes.js` |
| POST | `/api/tr/webhook` | 接收 Sumsub Webhook（TR 状态变更触发冻结/解冻联动、KYC 持久化、哈希回传、受益人档案捕获） | `routes/tr-routes.js` |
| GET | `/api/tr/webhook/recent` | 获取最近 Sumsub 事件 | `routes/tr-routes.js` |
| GET | `/api/tr/applicants` | **（v2.3 新增）** 查询已批准 Applicant 列表（对应 F-11 KYC 持久化） | `routes/tr-routes.js` |
| POST | `/api/tr/vasps/refresh` | **（v2.3 新增）** 刷新本地 VASP 目录缓存（对应 F-15） | `routes/tr-routes.js` |
| GET | `/api/tr/vasps` | **（v2.3 新增）** 按名称模糊查询本地缓存的 VASP 列表 | `routes/tr-routes.js` |
| GET | `/api/tr/txns/query-inbound` | **（v2.4 新增）** 灵活查询入金 Travel Rule 交易（供「入金检查」面板人工核对，任意组合 paymentTxnId/钱包/币种/链/金额区间/日期区间过滤条件） | `routes/tr-routes.js` |
| POST | `/api/tr/txns/inbound` | **（v2.4 新增）** 手动创建入金 Travel Rule 交易（"After Deposit" 直接 API，`direction=in`，对应 `POST /resources/kyt/txns`） | `routes/tr-routes.js` |

### 7.3 钱包地址白名单（v2.3 新增，独立路由前缀 `/api/wallet`，对应 F-14）

| 方法 | 路径 | 描述 | 文件 |
|------|------|------|------|
| POST | `/api/wallet/import` | 批量导入钱包地址到 Sumsub 白名单地址簿（单批 ≤10,000 条） | `routes/wallet-routes.js` |
| POST | `/api/wallet/hash` | 本地计算钱包地址的 SHA-256 哈希（调试/校验用，不调用 Sumsub API） | `routes/wallet-routes.js` |
| POST | `/api/wallet/applicants/:applicantId/link` | 将钱包地址关联到指定 Applicant | `routes/wallet-routes.js` |

### 7.4 Sumsub（KYC，旧路由）

| 方法 | 路径 | 描述 | 文件 |
|------|------|------|------|
| POST | `/api/sumsub/access-token` | 生成 KYC SDK AccessToken（单环境，遗留接口） | `index.js` |
| GET | `/api/sumsub/applicant` | 按 userId 查询 Applicant | `index.js` |
| GET | `/api/sumsub/applicant/:id/status` | 查询文档验证状态 | `index.js` |
| GET | `/api/sumsub/applicant/:id/review` | 查询最新审核详情 | `index.js` |
| GET | `/api/ngrok-url` | 获取当前 ngrok 公网地址 | `index.js` |
| GET | `/health` | 服务健康检查 | `index.js` |

### 7.5 本公司客户管理 + 出金自动化监控（v2.4 新增，独立路由前缀 `/api/company-clients`，对应 F-16）

| 方法 | 路径 | 描述 | 文件 |
|------|------|------|------|
| POST | `/api/company-clients` | 创建本公司客户 + 调 Sumsub 创建企业 Applicant | `routes/company-client-routes.js` |
| GET | `/api/company-clients` | 客户列表 | `routes/company-client-routes.js` |
| GET | `/api/company-clients/:id` | 客户详情 | `routes/company-client-routes.js` |
| PATCH | `/api/company-clients/:id` | 修改 `notifyEmail`/`status`/`fireblocksWorkspaceId` | `routes/company-client-routes.js` |
| POST | `/api/company-clients/:id/vaults` | 绑定 Vault/地址 + 触发 Sumsub payments 关联 | `routes/company-client-routes.js` |
| GET | `/api/company-clients/:id/vaults` | 绑定列表 | `routes/company-client-routes.js` |
| DELETE | `/api/company-clients/:id/vaults/:vaultId` | 解绑 | `routes/company-client-routes.js` |
| GET | `/api/company-clients/automation-events` | 自动化事件监控列表（`GET /api/tr/webhook` 回传结果后更新） | `routes/company-client-routes.js` |

### 7.6 交易对手地址簿（v2.4 新增，独立路由前缀 `/api/counterparties`，对应 F-18）

| 方法 | 路径 | 描述 | 文件 |
|------|------|------|------|
| POST | `/api/counterparties` | 新增对手方地址簿条目 | `routes/counterparty-directory-routes.js` |
| GET | `/api/counterparties` | 列表（供各手动表单下拉框加载，支持 `workspaceId`/`companyClientId`/`type`/`env`/`q` 过滤） | `routes/counterparty-directory-routes.js` |
| GET | `/api/counterparties/:id` | 详情 | `routes/counterparty-directory-routes.js` |
| PATCH | `/api/counterparties/:id` | 编辑 | `routes/counterparty-directory-routes.js` |
| DELETE | `/api/counterparties/:id` | 删除 | `routes/counterparty-directory-routes.js` |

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

### 8.5 数据库配置（v2.3 起非纯预留，建议配置）

| 变量名 | 说明 |
|--------|------|
| `DATABASE_URL` | PostgreSQL 连接串；未配置时 KYC 持久化（F-11）、受益人档案自动捕获（F-13，进而影响 F-03 分支1能否命中）、VASP 目录缓存（F-15）均自动降级为不可用，不影响其余核心合规流程 |

### 8.6 生产环境额外配置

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
| 数据库持久化 | KYC Applicant（F-11）、受益人档案（F-13）、VASP 缓存（F-15）三张表已建好并接入业务流程；Webhook 事件历史（`fb-event-log.js`/`tr-event-log.js`）仍为内存缓存，如需持久化须另行接入 |
| **冻结状态持久化** | `services/freeze-store.js` 当前为纯内存 `Map`，服务重启即丢失冻结映射关系；生产环境上线前必须改造为落盘存储（如 SQLite/PostgreSQL/Redis），否则重启后已冻结交易将无法通过 Sumsub 后续 Webhook 自动解冻，需要人工介入 |
| **链上哈希回传/受益人档案捕获的内存映射持久化** | `tr-hash-sync-store.js`、`counterparty-profile-capture-store.js`（F-12/F-13）同样是纯内存 `Map`，服务重启会丢失待处理条目；与冻结状态一样，生产环境建议评估是否需要落盘 |
| **确认链上哈希回传接口在生产账号可用** | `PATCH /resources/kyt/txns/{kytTxnId}/data`（F-12）在当前沙盒账号上对已存在记录仍返回 404，怀疑需 Sumsub 后台针对账号单独开启，务必上线前与 Sumsub 客户成功团队确认 |
| **钱包白名单前置条件确认** | F-14 钱包地址白名单导入/关联功能要求账号已在 Sumsub 注册为 VASP，且需在 Dashboard → Travel Rule Settings 中启用 Automated validation，两者均为 Sumsub 后台配置，务必上线前确认 |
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
| **分支1全自动提交误用过期/错误的受益人档案** | 受益人身份或钱包若在真实世界发生变更（如换绑钱包给另一实体），但本系统缓存的 `travel_rule_counterparty_profiles` 未同步更新，会导致分支1提交的受益人信息与实际不符 | 档案以"发送方 Applicant + 受益人钱包地址"联合唯一，钱包变更即视为新的组合、不会误命中旧档案；如受益人身份本身变更但钱包不变，需人工介入更新/清除该行 |
| **链上哈希回传接口 404** | `PATCH /resources/kyt/txns/{kytTxnId}/data` 在沙盒账号上对已存在记录返回 404，若生产环境同样受限，将导致哈希无法回传（不影响 TR 记录本身已提交/已通过） | 已确认代码路径本身正确；需与 Sumsub 客户成功团队确认账号侧是否需要单独开启该能力（见第 9 节） |
| **受益人档案捕获依赖 Webhook 到达顺序** | 受益人档案捕获需要 `applicantKytTxnCreated` 与 `applicantKytTxnApproved` 两个 Webhook 按序到达；若 Sumsub 未推送前者或推送顺序异常，会导致本次交易的受益人档案未被捕获（不影响本次交易本身的 TR 提交结果，仅影响"下次能否命中分支1"） | 与冻结/解冻联动共用同一套 Webhook 接收基础设施，signature 验证/重试机制一致；缺失时下次出金仍会退回分支2，不会中断流程 |

---

*文档结束 — 如有变更请更新版本号并注明修改内容*
