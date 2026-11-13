# 产品需求文档（PRD）

**项目名称**：Fireblocks × Sumsub Travel Rule 合规集成平台
**文档版本**：v2.5
**撰写日期**：2026-07-13
**最近更新**：2026-08-19（v2.5：补齐 F-19～F-26，修正第 9 节已过时的上线检查项与场景 B 冻结顺序，数据模型扩充至 28 张表）
**文档状态**：草稿（Draft）
**文档所有人**：Richie Ruan

> **v2.5 修订摘要**（2026-08-19，依据代码基线 `f214a4b` 全量复核）
>
> 本次修订源于一轮完整的代码-文档一致性审查（详见 `docs/COMPLIANCE_REVIEW.md`），修正了两处
> **会直接误导合规判断**的描述：
> 1. 第 9 节此前将冻结状态/哈希回传/受益人档案捕获列为「纯内存 Map，上线前必须落盘」——
>    实际三者早已完成持久化并接入启动时重载流程，旧描述会得出"系统尚不可上线"的错误结论
> 2. 第 2.2 节场景 B 的入金步骤顺序此前记为「提交 TR → 冻结」——实际 2026-08-18 的竞态修复
>    已将冻结提前至 TR 提交**之前**，旧顺序描述的正是那个已知有缺陷的旧流程
>
> 另新增 F-19～F-26 共 8 项此前未记录的能力，数据模型由 8 张表补至 28 张，
> API 一览由约 40 个端点补至约 90 个。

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
| 多环境支持 | 同一套代码支持多Sumsub 环境切换 |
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
步骤0：对手方预检匹配（见 F-19）—— 查 travel_rule_incoming_requests 是否已有对手方 VASP
       在链上转账前主动发起的 Incoming Transfer Request 记录
       ├─ 命中且「归属已确认 + 已批准」→ 合规检查已在资金到账前完成，直接放行，不冻结、不再提交
       ├─ 命中但未确认/被拒/待定 → 对手方无视未通过的检查仍然转账 → 立即冻结 + compliance_flag，转人工
       └─ 未命中 → 落入下方 After Deposit 自主提交流程
       ↓
步骤0b：本公司客户 / 交易对手地址簿匹配（见 F-16、F-18）
  收款地址命中已登记本公司客户（且 KYB 已通过）→ 复用其已审核身份，不再新建匿名 Applicant
  发送方地址命中交易对手地址簿          → 带上已登记的对手方身份 + VASP internalId
       ↓
步骤1：查重
  链上哈希（txHash）可用 → 仅凭它查询 Sumsub 是否已有入金 TR 记录（最可靠的唯一标识）
  txHash 不可用 → 必须同时具备发送方钱包 + 受益人钱包 + 交易金额，
                  金额按 ±1 范围匹配；三者缺一律判定为未找到
       ↓ 无记录
步骤2：⚠️ 先冻结该笔 Fireblocks 交易（POST /v1/transactions/{txId}/freeze）
       —— 冻结必须发生在任何可能触发 Sumsub webhook 的调用之前，见下方「冻结顺序」说明
       ↓
步骤2a：尝试直接 API 创建
       （POST /resources/applicants/{applicantId}/kyt/txns/-/data，type=travelRule, direction=in）
       ↓ 失败（缺链上哈希 / KYB 未过 / 其它 HTTP 错误）
步骤2b：降级为 WebSDK 方式 — 检查/创建 Applicant + 生成入金 WebSDK Token
       ↓
步骤3：把提交后才知道的 applicantId / kytTxnId 补写回步骤2 已登记的冻结记录
       ↓
步骤4：仅当产生了真实 SDK 链接（sdk_created）时才发邮件；直接 API 成功（created）不再发送
       无实质内容的"已收到/处理中"通知（2026-08-10 调整）
       ↓
Sumsub 完成合规核查，推送 Webhook：
  applicantKytTxnApproved → 自动解冻交易
  applicantKytTxnRejected → 保持冻结，标记人工处理
  applicantKytOnHold      → 保持冻结；能反查到已登记本公司客户（或已持久化的通用分支交易记录）
                            时，自动生成并发送验证/确认链接（见 F-17，不限 Unhosted Wallet 场景）
```

**⚠️ 冻结顺序说明（2026-08-18 竞态修复，v2.5 修正）**

冻结**必须**在 TR 提交之前完成。v2.4 及更早版本的文档与实现均为「先提交 TR、后冻结」，
该顺序存在一个已实测复现的竞态：Sumsub 收到提交请求后可能几乎瞬间完成审核并推回
`applicantKytTxnApproved`（沙盒环境或配置了自动审核规则时很容易发生）。若该 webhook 早于
我方的冻结 API 调用完成，`freeze-coordinator-service.js` 处理解冻时会发现 `freeze-store`
中尚无任何登记记录，判定"无对应冻结记录，无需操作"直接跳过；冻结随后才真正生效，
但已无任何后续事件会重新触发解冻检查，**该笔交易将永久滞留冻结状态**。

现行实现把冻结提前到所有可能触发 Sumsub webhook 的调用之前，并以 `fb:{fbTxnId}` 前缀 key
作为最可靠的匹配路径，从根本上消除该时间窗口——无论 Sumsub 审核多快，
我方的 `freeze-store` 登记都已先行就位。
实现位置：`services/fireblocks-transaction-service.js` 步骤2。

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

- ~~开发人员可通过 `/api/fireblocks/test/outbound` 和 `/api/fireblocks/test/inbound` 接口模拟 Webhook 事件~~
- **⚠️ v2.5 变更：这两个模拟端点已于 2026-08-19 删除**（连同 CLI `npm run test:mock`）。它们调用的是与真实 webhook 完全相同的处理链路，且交易 ID / 收件邮箱等字段全部由调用方指定——可冻结任意一笔真实交易、向任意地址发送含 WebSDK 链接的邮件、在生产 Sumsub 账号写入合规记录；而风险表长期承诺的「生产环境禁止测试接口」从未在代码中实现。详见 `COMPLIANCE_REVIEW.md` C-03
- **替代方式**：从 Fireblocks 侧重发 webhook（保留完整签名校验，最贴近真实）、`POST /api/tr/direct-submit`（手动出金直接提交）、`POST /api/tr/txns/inbound`（手动入金检查 Step B）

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
| ~~模拟出金~~ | ~~`POST /api/fireblocks/test/outbound`~~ | **已于 2026-08-19 删除**，见本节下方说明 |
| ~~模拟入金~~ | ~~`POST /api/fireblocks/test/inbound`~~ | **已于 2026-08-19 删除**，见本节下方说明 |
| 冻结记录恢复 | `POST /api/fireblocks/freeze/register` | 服务重启导致内存冻结记录丢失时，手动重新注册，便于后续解冻联动 |
| ~~CLI 测试脚本~~ | ~~`npm run test:mock`~~ | **已于 2026-08-19 随上述端点一并删除**（`scripts/test-mock-tr.js`） |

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
- Fireblocks 推送 `TRANSACTION_STATUS_UPDATED`（`status=COMPLETED`）事件后，取出链上哈希，调用 `PATCH /resources/kyt/txns/{kytTxnId}/data/info`（请求体 `{ paymentTxnId: <txHash> }`）回传
- 两个异步条件（Sumsub 记录 ID 已知 + 链上哈希已知）都满足才会触发回传；纯内存映射，服务重启后需人工通过 `POST /api/tr/proxy` 手动补齐
- **✅ v2.5 更正：此前记录的「PATCH 返回 404、疑似需 Sumsub 账号侧开通」是误诊，已不成立**。旧实现调用 `PATCH /resources/kyt/txns/{id}/data` + 请求体 `{ txnHash }`，**路径和字段名都错了**：官方字段是 `info.paymentTxnId`（与创建 TR 记录时同一字段），端点是 `PATCH .../data/info`。已于 2026-08-08（commit `26359ec`）修正，不需要联系 Sumsub 开通任何权限
- **失败处理**：回传失败（任何原因）时，`travel_rule_hash_sync_pending` 行标记为 `status='failed'` 并记录 `last_error`，**保留不删除、不自动重试**；TR 记录本身不受影响。**⚠️ 注意：完成通知邮件（F-25）与回传在同一个 try 块内且位于其后，因此回传失败时通知邮件也不会发出**，合规运营侧无任何提示。人工补救用 `PATCH /api/tr/txns/:txnId/hash`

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
- **自动匹配与提交**：出金 webhook 到达时，按 `(workspaceId, vaultAccountId)` 优先、`(workspaceId, address)` 兜底匹配已登记客户；命中且该客户**已有 `sumsub_applicant_id`**（客户登记成功那一刻即写入，与下方的 KYB 审核结果无关）时：
  - 已有受益人档案（F-13）→ 直接调用 Sumsub existing-applicant API 全自动提交，跳过 SDK
  - 无受益人档案 → 复用 F-03 分支2 的 WebSDK 兜底逻辑，链接发到该客户的 `notify_email`
  - 客户命中但尚未拿到 `sumsub_applicant_id`（客户登记本身还没跑通）→ 暂缓提交，登记为 `matched_no_applicant`，不冻结不报错，等待下次交易重试

  > **⚠️ v2.5 更正**：本条目此前把网关条件写成"KYB 已通过审核"，对应分支写成"KYB 尚未通过审核 → `matched_kyb_pending`"——这一描述已过时。代码注释明确记录：*"KYB 审核结果不再作为出金自动化的前置阻塞条件……kyb_status 只在「本公司客户管理」列表上展示审核进度，不再影响本模块的自动化流程"*（`company-outbound-service.js`，用户已确认此调整）。真正的网关条件是**该客户是否已拿到 `sumsub_applicant_id`**，与 KYB 审核结果（`approved`/`pending`/`rejected`）无关——只要 Applicant 已创建，不管 KYB 审到哪一步，都会正常走全自动提交或 WebSDK 兜底。**入金侧的等效逻辑未受影响**：F-04 步骤0 复用已登记客户身份时仍然要求 `kyb_status === 'approved'`（`fireblocks-transaction-service.js` 判断未改），这一条只针对出金场景1。
- **结果通知**：Sumsub 回传 `applicantKytTxnApproved`/`applicantKytTxnRejected` 后，按该客户的 `notify_email`（逐客户独立配置，不复用全局 `DEFAULT_NOTIFY_EMAIL`）发送结果通知邮件
- **监控面板**：`travel-rule.html` 新增「🏢 公司出金自动化」Tab，含客户管理、Vault/Payment 绑定、自动化事件监控（`travel_rule_automation_events` 表，`scenario` 字段为后续三个场景预留）三个子面板

#### F-17：出/入金 on-hold 自动补救（v2.4 新增，v2.5 修正范围描述）

Travel Rule 提交后 Sumsub 可能将交易转入 `applicantKytOnHold`——最常见的原因是 VASP Attribution
未识别到对手方 VASP、判定为 Unhosted Wallet，需生成外部 WebSDK 验证链接发给发送方证明其对收款
钱包的所有权（[官方流程](https://docs.sumsub.com/docs/unhosted-wallet-verification)）；但 Sumsub
也可能因其它原因（要求发起人补充/确认交易信息等）将交易置为 on-hold。已用真实沙盒账号验证
Unhosted Wallet 全流程（`docs/INTEGRATION_GUIDE.md` 3.22 节记录了完整请求/响应示例）。

> **⚠️ v2.5 更正**：本功能实现所在的文件仍叫 `unhosted-wallet-service.js`（沿用最初的命名），
> 但触发范围已于 2026-08-08（早于本文档 v2.5 的核对时间）扩大为**任意 on-hold 原因**，不再要求
> 交易带 Unhosted Wallet 标签；且**同时覆盖出金与入金两个方向**，标题与下述描述已按此更正。
> 提交时（分支1/2、F-16 场景1）均不检查 Sumsub 响应的 `status` 字段——`created` 与 `onHold`
> 一律视为提交成功，是否被挂起完全由后续这条 webhook 单独判定。

- **触发范围**：收到 `applicantKytOnHold` 后取 `GET /resources/kyt/txns/{id}/one`，只要
  `direction` 为 `out` 或 `in` 就进入本流程；入金场景**仅处理**「After Deposit」自主发起
  （F-04 未命中对手方预检时的兜底流程），对手方 VASP 主动发起的入金预检
  （`travel_rule_incoming_requests` 表有对应记录）走的是完全不同的合规判断，已由该表专属的
  处理器单独处理（只更新数据库状态，不生成链接/不发邮件），二者互不干扰
- **生成验证链接（分两级尝试）**：
  1. 优先走官方 Unhosted Wallet 流程——取 `scoringResult.applicantActions[].applicantActionId`
     → `GET /resources/applicantActions/{actionId}/one` 拿到 `review.levelName` →
     `POST /resources/sdkIntegrations/levels/{levelName}/websdkLink` 生成外部链接；action 已
     `reviewStatus=completed`（同一钱包此前已验证过，Sumsub 会缓存结果）时跳过，不生成新链接
  2. 找不到可用 `applicantAction`（说明 on-hold 不是钱包归属权验证场景，而是其它原因）时，退回
     直接调用 `POST /resources/tr/sdk/init`（与出金分支2同一接口）生成一个通用确认链接
- **收件人解析（三条路径，依次尝试）**：优先查 F-16 的 `travel_rule_automation_events`（公司
  出金自动化场景）取 `notify_email`；查不到则回退查 `travel_rule_fireblocks_transactions`
  （F-02 通用分支1/2 场景，按 `tr_txn_id` 反查 `user_email`）；仍查不到则按 KYT 记录的
  `externalUserId` 反查本公司客户表取 `notify_email`（覆盖"直接提交"面板等前两条查不到的入口）。
  **三条均未命中时静默放弃**（仅打日志，不告警）——TR 记录本身不受影响，但不会自动发出通知，
  需合规人员在页面手动生成补发；这是该自动化流程里唯一非全自动兜底的环节，通常发生在发起人
  既非已登记本公司客户、其提交记录也因数据库故障未成功持久化的场景
- **去重**：进程内存 Set（重启丢失）+ 持久化查重（发送前查 `travel_rule_status_events` 是否已有
  该 `kytTxnId` 的 `websdk_link` 记录，不管是本流程自动生成还是合规人员手动生成的），双重防止
  Sumsub webhook 重推或服务重启窗口期内重复发信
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

#### F-19：入金对手方预检（Incoming Transfer Request，v2.5 补记）— **已于 2026-09-23 停用**

> **停用说明（2026-09-23）**：本功能已整体移除，入金一律走 F-04「After Deposit 主动查询」。
> 三条理由：
> 1. **冗余**——F-04 第一步 `trService.findInboundTxn()` 直接按
>    `data.type=travelRule;data.info.direction=in` 向 Sumsub 查询这笔入金是否已有 TR 记录。
>    对手方若真的通过 Sumsub 网络发起过预检，那条记录就在 Sumsub 里，主动查询同样能查到、
>    同样会放行（`existingIn.found` → `needsFreeze=false`）。本地镜像表提供不了额外信息。
> 2. **有害**——登记入口（`handleApplicantKytTxnCreated`）从不校验方向，出金记录会被一并登记，
>    且 `extractWallets()` 把 applicant 当我方、counterparty 当对方，对出金正好反了：我方发送
>    地址存进 `destination_wallet`、对方接收地址存进 `origin_wallet`。日后同一地址对的真实入金
>    `findMatch` 恰好命中该出金行 → 误冻结（脏行未 approved）或误放行（脏行已 approved）。
>    已发生过一次真实误冻结事故（邮件标题 Inbound、正文 Direction 为 OUT）。
> 3. **实测无效**——历史 239 行记录中，匹配到真实入金的 0 条，归属权自动确认的 0 条。
>
> **保留**：`travel_rule_incoming_requests` 表与数据、`GET /api/fireblocks/incoming-requests`
> 只读列表、前端「TR记录」页的只读展示，仅作审计痕迹。
> **移除**：`incoming-transfer-service.js` 整个服务、`findMatch`/`markMatched`/`exists` 等全部
> 写入与匹配函数、`POST .../ownership` 人工归属确认接口、`notifyInboundPrecheckReleased`/
> `notifyInboundPrecheckMismatch` 两个通知函数、以及 `unhosted-wallet-service.js` 里据此排除
> 入金补救流程的守卫。
> 迁移 `039_tr_incoming_requests_direction.sql` 补记了 `direction`/`record_type` 两列，并把可
> 本地确认的出金脏行移出匹配池。

以下为停用前的原始描述，保留备查：

对应 Sumsub 官方 "Check Travel Rule Transactions Sent by Counterparty VASPs" 流程。与 F-04 的
「After Deposit 自主提交」是入金侧的**两条并列路径**：F-04 是我方在资金到账后主动补发起核查，
本功能则是对手方 VASP 在**链上转账之前**主动通过 Sumsub 网络发起数据交换，我方确认钱包归属权后，
由 Sumsub 完成数据交叉核对并给出 approved/rejected。

- **路径判别**：`applicantKytTxnCreated` 到达时，先按 `freeze-store.js` 判断该 `kytTxnId` 是否为我方自主创建
  （自主提交冻结时会以 `trTxnId` 和 `app:{applicantId}` 两个 key 登记同一 entry）。命中即交给 F-04 现有流程，
  本模块不介入；未命中才视为对手方发起的预检
- **归属权确认**：`POST /api/fireblocks/incoming-requests/:kytTxnId/ownership` 供合规人员确认/拒绝该收款钱包归属我方；
  记录读取 `needMasking` 决定受益人数据是否需要脱敏返回
- **与真实到账的对账**：真实入金 webhook 到达时按「发送方钱包 + 收款钱包」匹配已登记的预检记录：
  - 已确认归属 + 已批准 → **直接放行，不冻结**（合规检查已在资金到账前完成）
  - 命中但未确认 / 被拒 / 仍待定 → 对手方无视未通过的检查仍然转账，属官方文档强调的「不得入账」场景
    → **立即冻结 + `compliance_flag`**，转人工裁定
  - 完全未命中 → 回退 F-04 After Deposit 自主提交流程（行为不变）
- **数据表**：`travel_rule_incoming_requests`；**面板**：`GET /api/fireblocks/incoming-requests`

#### F-20：同一客户内部 Vault 转账跳过 TR（v2.5 补记）

当交易双方均为同一 Workspace 内的 `VAULT_ACCOUNT`，且按 `findClientByVaultOrAddress()` 查得
**两端绑定的是同一个本公司客户**时，判定为客户自己的内部倒仓/资金调度，而非两个不同实体间的转账，
不属于 Travel Rule 覆盖范围（提交上去只会产生无意义的自我验证请求，甚至因发送方=受益人被 Sumsub 拒绝）。

- 整个 TR 提交（出金分支1/2、入金 After Deposit）全部跳过，**入金也不执行冻结**
- 仍落一条 `action='internal_transfer_no_tr'` 的记录到 `travel_rule_fireblocks_transactions`，保留可追溯性
- 用独立 action 值（非 `'skipped'`），确保 `fireblocks-routes.js` 的 `recordEvent()` 不会因看到 `'skipped'` 而整体跳过落库

#### F-21：Sumsub 多租户凭证管理（v2.5 补记）

早期为 sandbox/production 两套静态 `.env` 凭证；现支持按 `(clientId, env)` 登记任意多套凭证，
供多个 Sumsub 租户共用一套部署。

- **数据表**：`sumsub_credentials`（`secret_key_enc` / `webhook_secret_enc` 经 **AES-256-GCM** 加密后落库，
  见 `services/credential-crypto.js`；`CREDENTIAL_ENCRYPTION_KEY` 未配置时加解密**直接抛错，不允许明文兜底**）
- **端点**：`GET|POST /api/tr/credentials`、`PATCH|DELETE /api/tr/credentials/:id`、`POST /api/tr/credentials/test-connectivity`
- **Webhook 精确匹配**：Sumsub webhook payload 自带 `clientId` + `sandboxMode` 布尔字段，
  按 `(clientId, sandboxMode→env)` 直接定位唯一一条凭证验签，已废弃早期"把该 clientId 名下所有凭证的
  webhookSecret 挨个试一遍猜环境"的模糊做法（2026-08-08 用户明确约定）
- **凭证解析优先级**：手动/页面操作的事件一律以页面顶部的凭证选择为准（`topBarCredentialId`），
  见 `services/sumsub-credential-resolver.js`
- **快速失败约定**：与项目内其它 `*-persistence-service.js` 的 fail-open 惯例**相反**——
  数据库不可用时读方法返回空、写方法抛错。理由：凭证是主流程解析 Sumsub 身份的必要输入，
  静默跳过会导致**用错凭证**，比直接失败更危险

#### F-22：Fireblocks 多 Workspace 凭证入库（v2.5 补记）

2026-08-14 由「`auth/` 目录下的 `.key` 文件 + `config/fireblocks-workspaces.json`」迁移至数据库存储。
迁移动因是排查远端 EROFS 报错时发现：部署脚本把 `auth/` 挂载为只读、`config/` 干脆未挂载，
新增 Workspace 要么写入失败、要么下次重新部署时静默丢失。

- **数据表**：`fireblocks_workspaces`（`secret_key_pem_enc` 同样经 AES-256-GCM 加密）、
  `fireblocks_workspace_sumsub_bindings`（Workspace ↔ Sumsub 凭证绑定，决定该 Workspace 的事件走哪个 Sumsub 环境）
- **端点**：`GET|POST /api/fireblocks/workspaces`、`PATCH|DELETE /api/fireblocks/workspaces/:id`、
  `POST /api/fireblocks/workspaces/:id/test-connectivity`、`PUT /api/fireblocks/workspaces/:workspaceId/sumsub-binding`
- **同步缓存**：`fireblocks-client.js` 的凭证解析全程是同步调用链，故缓存为同步 `Map`，
  在 `src/index.js` 启动时 `await reloadCache()` 后才开始接收请求
- **向后兼容**：查找时先查数据库缓存，未命中回退旧文件配置；新增/改名/删除只作用于数据库
- **网络类型（2026-11-13 新增）**：`fireblocks_workspaces.network_type`（`mainnet` / `testnet`），新增 Workspace 必选、列表里可改，
  决定该 Workspace 读写哪套资产对照表，见 F-28 与 `docs/ASSET_CODE_MAPPING.md`；默认凭证的网络类型来自环境变量 `FIREBLOCKS_NETWORK_TYPE`

#### F-23：登录网关与操作审计日志（v2.5 补记，详见 `docs/AUTH_AND_AUDIT_LOG.md`）

- **登录墙**：`AUTH_ENABLED=true` 时启用，基于 `express-session` + `connect-pg-simple`（`session` 表）；
  密码以 **bcryptjs** 单向哈希存于 `app_users.password_hash`。中间件挂在 `express.static` 之前，
  静态页面（`travel-rule.html` 等）一并受保护，不只挡 `/api/*`
- **免登录白名单**：`/health`、`/login.html`、`/auth/*`、以及两个外部 webhook
  （它们以签名而非会话认证，也无法携带浏览器 session cookie）
- **闲置登出**：`rolling: true` + `SESSION_IDLE_TIMEOUT_MINS`（默认 5 分钟，当前部署为 10 分钟）
- **审计日志**：`app_audit_log` 表记录所有 `/api/*` 的 POST/PUT/PATCH/DELETE 请求
  （不含两个 webhook——它们已有独立事件表；不含 GET——避免被列表页高频查询灌爆）。
  请求体经**递归脱敏**后入库（`SENSITIVE_KEYS` 黑名单）。挂 `res.on('finish')` 异步写入，不拖慢响应
- **端点**：`POST /auth/login`、`POST /auth/logout`、`GET /auth/me`、`GET /api/audit-log`
- **CLI**：`scripts/create-admin-user.js`、`scripts/change-password.js`

#### F-24：邮件模式与 Level 的运行时配置（v2.5 补记）

此前两者都只能改 `.env` 并重启进程，现改为数据库单行表 + 页面开关，改完即时生效。

| 能力 | 数据表 | 端点 | 说明 |
|------|--------|------|------|
| 邮件模式 | `app_mail_settings` | `GET` / `PUT /api/mail-settings`、`PUT /api/mail-settings/real-transport` | `mode`：`mailtrap`（沙盒拦截，永不真投递）或 `real`（真实投递）；`real` 模式下再选 `smtp` 或 `graph` |
| Level 配置 | `app_level_settings` | `GET` / `PUT /api/level-settings` | `kycLevelIndividual` / `kycLevelCompany` / `trLevelNames`（逗号分隔，首项为当前默认）/ `completionNotifyEmail` |

- **Graph 投递方式**：公司 M365 租户禁用 SMTP AUTH 后，nodemailer 走 SMTP 协议本身不通，
  改用 Microsoft Graph API 的 `sendMail`（HTTPS + OAuth2 client credentials），
  见 `modules/src/notification/graph-mail-transport.js`
- `config.js` 中的同名字段仍保留，但**仅作为数据库不可用时的兜底默认值**，业务逻辑不再直接读取

#### F-25：出金 Travel Rule 完成通知邮件（v2.5 补记）

链上哈希成功回传/补录到 Sumsub 后，向合规运营邮箱发送一封「出金 Travel Rule 已完成」通知，
闭合合规闭环的最后一环。

- **收件人**：`app_level_settings.completion_notify_email`（固定的内部运营/合规邮箱，**不是客户地址**），
  未配置时跳过发送，不视为异常
- **触发点**：`tr-hash-sync-service.js` 自动回传成功后，或 `PATCH /api/tr/txns/:txnId/hash` 手动补录成功后
- **过滤**：仅 `direction === 'out'` 触发
- **实现**：`services/tr-completion-notify-service.js` → `notification.service.js` 的 `sendTrCompletionEmail()`

#### F-26：Fireblocks 资产新增监测与地址中间表（v2.5 补记）

Fireblocks 在 Vault 账户/白名单钱包首次收到某币种时会自动挂载该资产并推送事件。本系统监听这两类事件，
维护本地地址中间表，让 webhook 到达时的钱包地址解析优先走本地数据库而非实时 API。

- **监听事件**：`vault_account.asset.added`、白名单钱包的 `asset.added`
  （payload 不含链/网络信息，需另调 `GET /v1/assets/{assetId}` 补充）
- **数据表**：`fireblocks_vault_addresses`、`fireblocks_whitelisted_addresses`
- **地址解析顺序**（2026-08-08 调整为**中间表优先**）：先查本地中间表（纯本地读，不受 Fireblocks 限流/网络抖动影响），
  未命中才回退实时 API 按 entity 类型分派查询（`VAULT_ACCOUNT` / `EXTERNAL_WALLET` / `INTERNAL_WALLET` 各走不同端点）
- **端点**：`POST /api/fireblocks/vault-addresses/sync`、`GET /api/fireblocks/vault-addresses`、
  `POST /api/fireblocks/vault-addresses/:id/unbind`、`POST /api/fireblocks/whitelist-addresses/sync`、
  `GET /api/fireblocks/whitelist-addresses`、`GET /api/fireblocks/vault-asset-events`、
  `GET /api/fireblocks/whitelist-wallet-events`
- **自动绑定**：新增资产地址可自动关联到已登记的本公司客户 / 交易对手地址簿条目

#### F-27：Webhook 幂等认领（v2.5 补记）

Fireblocks 可能因超时或人工重发而重投同一事件（顺序重投），也可能几乎同时投递两份（并发重投）——
后者会击穿"先查状态再处理"的朴素做法（两个请求可能都读到"尚未处理"）。

- 用一条原子 `INSERT ... ON CONFLICT DO NOTHING` **认领**事件（`fireblocks_webhook_events` 表），
  插入成功者处理、失败者（说明已被认领）直接跳过，一次防住两种重投
- `eventKey` 按事件语义类别构造：`create:{id}` / `completed:{id}` / `vault_asset:{acct}:{asset}` / `wallet_asset:{wallet}:{asset}`
- **仅对真实 webhook 生效**（原先被豁免的 `/test/outbound`、`/test/inbound` 两个模拟端点已于 2026-08-19 删除，见 F-09）
- 失败标记为 `error` 而非删除（此时已向 Fireblocks 返回 200，不会因失败重投），保留供运营排查，不自动重试

#### F-28：Fireblocks 资产代码 → 通用币种代码 + 链（2026-11-13 补记，详见 `docs/ASSET_CODE_MAPPING.md`）

Fireblocks webhook 只带内部 `assetId`（`USDT_ERC20`、`TRX_USDT_S2UZ`），而 Sumsub 要的是通用币种代码和链名（`USDT` + `ETH`、`USDT` + `TRX`）。
此前 `assetId` 被原样同时填进 `currencyCode` / `cryptoChain` 提交给 Sumsub，邮件里也展示 `USDT_ERC20`。

- **只在两个出口转换**：发给 Sumsub 的请求体（自动/手动出入金、WebSDK、Wallet Address Book、绑定钱包、入金查询过滤）与邮件；
  地址簿匹配、白名单冲突、自动绑定去重、数据库存储仍全部用原始 `assetId`
- **两套公共对照表（主网 / 测试网），存数据库，不按 Workspace 分**：`fireblocks_asset_catalog`（资产：币种代码、资产名称、链代码、链名称）、
  `fireblocks_blockchain_catalog`（链）、`fireblocks_asset_catalog_sync`（刷新记录）；数据来自 Fireblocks `GET /v1/assets`（`displaySymbol`）与
  `GET /v1/blockchains`（`legacyId`）。重启不用重拉
- **按 Workspace 的网络类型选表**：Workspace 管理里手动选 Mainnet / Testnet（不做 API 探测）；选错时拒绝写表并打日志，不污染公共表
- **查询顺序**：公共表 → 表里没有才查 Fireblocks 单个资产（资产 1 次 + 链 1 次，查到入表）→ 内置原生资产兜底 → 原样返回；
  取消原先的 6 小时整份重载，改为每周一次自动刷新（首次建表同路径），平时 0 次请求
- **端点**：`GET /api/fireblocks/asset-catalog/status`（现状 + 累计请求次数）、`POST /api/fireblocks/asset-catalog/refresh`（手动刷新）
- **迁移**：`048_fireblocks_asset_catalog.sql`；已有 Workspace 升级后默认 `mainnet`，测试网的需手动改为 Testnet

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
| 邮件 | Nodemailer（Mailtrap 沙盒 / 真实 SMTP）+ Microsoft Graph API（M365 禁用 SMTP AUTH 时），运行时可切换 |
| 数据库 | PostgreSQL 15，共 28 张表 / 32 个迁移（见第 6.1 节与 `docs/DATABASE_MIGRATIONS.md`）。**v2.5 起已是事实必需依赖**——登录/审计、多租户凭证、Workspace 凭证、运行时配置、冻结状态持久化均依赖它 |
| 认证 | express-session + connect-pg-simple（`session` 表）；密码 bcryptjs 哈希 |
| 密码学 | AES-256-GCM（凭证静态加密）、HMAC-SHA256（Sumsub 验签）、RSA-SHA512（Fireblocks 验签）、RS256 JWT（Fireblocks API 鉴权） |
| 缓存 | Redis 7（仍为预留，未接入业务逻辑） |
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
| applicant_type | VARCHAR(20) | `individual` / `company` |
| level_name | VARCHAR(255) | 创建时使用的 KYC/KYB Level |
| env | VARCHAR(20) | `sandbox` / `production` |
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
| counterparty_type | VARCHAR(20) | `individual` / `company` |
| counterparty_info | JSONB | 受益人 firstName/lastName 或 companyName |
| counterparty_vasp_internal_id | VARCHAR(64) | 对方 VASP internalId（从已完成的 KYT 记录捕获） |
| currency_code / crypto_chain | VARCHAR(20) | 币种/链 |
| env | VARCHAR(20) | `sandbox` / `production` |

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
| `travel_rule_company_clients` | `external_user_id`（唯一）、`fireblocks_workspace_id`、`sumsub_applicant_id`、`company_info` JSONB、`notify_email`、`kyb_status`（`pending`/`approved`/`rejected`）、`status`（`draft`/`applicant_created`/`active`/`disabled`）、`env` | 本公司客户登记表 |
| `travel_rule_company_client_vaults` | `company_client_id` FK、`fireblocks_vault_account_id`、`address`、`asset_id` | 客户 ↔ Fireblocks Vault/地址绑定，一个客户可绑定多条 |
| `travel_rule_automation_events` | `scenario`（本次固定 `company_out_company`，为后续场景预留）、`fb_txn_id`、`company_client_id` FK、`match_status`、`tr_txn_id`、`tr_outcome`、`email_sent`/`email_to` | 自动化流程监控日志，新监控面板的唯一数据源 |

同样遵循"fail-open"约定：`fireblocks-transaction-service.js` 主流程侧的读取（客户匹配）失败一律静默降级为"未匹配"，回退现有分支1/2；管理侧的增删改（`company-client-routes.js`）失败则正常返回 5xx，由前端管理面板展示错误。

#### v2.5 补记：完整表清单

截至基线 `f214a4b`，数据库共 **28 张表 / 32 个迁移文件**（`docker/migrations/001~032`，
迁移机制见 `docs/DATABASE_MIGRATIONS.md`）。上文已详述的表不再重复，此处补齐其余部分。

**A. 内存状态的持久化影子表**（v2.4 起陆续落地，**取代了第 9 节此前"纯内存、上线前必须落盘"的描述**）

| 表 | 关键字段 | 说明 |
|------|---------|------|
| `travel_rule_inbound_freezes` | `fb_txn_id`、`kyt_txn_id`、`applicant_id`、`direction`、`workspace_id`、`frozen`、`frozen_at`、`unfrozen_at`、`tr_on_hold_at`、`tr_rejected_at` | `freeze-store.js` 内存 Map 的持久化影子，**当前活跃冻结工作队列**。`src/index.js` 启动时经 `rehydrateFreezeStore()` 重新加载回内存，使冻结映射跨重启存活。写入为 best-effort 不 await（见 `COMPLIANCE_REVIEW.md` D-03） |
| `travel_rule_hash_sync_pending` | `fb_txn_id`（主键）、`applicant_id`、`kyt_txn_id`、`txn_hash`、`env`、`status` | F-12 链上哈希回传的待处理队列。**v2.5 起出入金共用**（按 `fb_txn_id` 主键，不关心方向） |
| `travel_rule_counterparty_capture_pending` | `fb_txn_id`、`applicant_id`、`sender_wallet`、`counterparty_wallet`、`currency_code`、`crypto_chain`、`env`、`kyt_txn_id` | F-13 受益人档案捕获的待处理队列 |

**B. 合规留痕与业务历史表**

| 表 | 关键字段 | 说明 |
|------|---------|------|
| `travel_rule_fireblocks_transactions` | `fb_txn_id`、`tr_txn_id`、`direction`、`action`、`tr_status`、`frozen`、`user_email`、`workspace_id` | 每笔 Fireblocks 交易的完整历史快照，**各自动化分支共用的审计表** |
| `travel_rule_status_events` | `kyt_txn_id`、`txn_id`、`env`、`event_type`（`webhook`\/`status_query`\/`approve`\/`reject`\/`websdk_link`）、`payload` | 按交易归类、可回溯的**状态变化历史**。与 `tr-event-log.js`（内存最近 50 条、不按交易归类、重启即丢）互补 |
| `travel_rule_incoming_requests` | `kyt_txn_id`、`need_masking`、`destination_wallet`、`origin_wallet`、`ownership_status`、`tr_status`、`matched_fb_txn_id`、`counterparty_info` | F-19 对手方预检记录 |
| `travel_rule_direct_submissions` | 请求体/响应体、发送方与受益人身份、`success` | 手动出金直接提交历史，供前端"历史记录"下拉一键回填 |
| `travel_rule_inbound_check_submissions` | 同上（入金侧对称实现） | 手动入金检查 Step B 提交历史 |
| `fireblocks_webhook_events` | `event_key`（唯一）、`event_category`、`resource_id`、`status` | F-27 幂等认领表 |

**C. 凭证与配置表**

| 表 | 关键字段 | 说明 |
|------|---------|------|
| `sumsub_credentials` | `client_id`、`env`、`app_token`、**`secret_key_enc`**、**`webhook_secret_enc`**、`is_default`、`is_active` | F-21 多租户凭证，密钥列 AES-256-GCM 加密 |
| `fireblocks_workspaces` | `id`、`label`、`api_key`、**`secret_key_pem_enc`**、`api_url` | F-22 多 Workspace 凭证，私钥 AES-256-GCM 加密 |
| `fireblocks_workspace_sumsub_bindings` | Workspace ↔ Sumsub 凭证绑定 | 决定某 Workspace 的事件走哪个 Sumsub 环境（**同时决定 webhook 签名强制策略**，见 `COMPLIANCE_REVIEW.md` C-02） |
| `app_mail_settings` | 单行表：`mode`、`real_transport` | F-24 邮件模式运行时开关 |
| `app_level_settings` | 单行表：`kyc_level_individual`、`kyc_level_company`、`tr_level_names`、`completion_notify_email` | F-24 Level 运行时配置 |

**D. 认证与审计表**

| 表 | 关键字段 | 说明 |
|------|---------|------|
| `app_users` | `username`、**`password_hash`**（bcryptjs）、`display_name`、`status`、`last_login_at` | F-23 后台账号 |
| `session` | `sid`、`sess`、`expire` | `connect-pg-simple` 会话表 |
| `app_audit_log` | `user_id`、`username`、`method`、`path`、`status_code`、`duration_ms`、`request_body`（**已脱敏**）、`ip` | F-23 操作审计 |

**E. Fireblocks 地址中间表**

| 表 | 关键字段 | 说明 |
|------|---------|------|
| `fireblocks_vault_addresses` | `workspace_id`、`vault_account_id`、`asset_id`、`address`、`network`、`bound_user` | F-26 Vault 地址缓存 |
| `fireblocks_whitelisted_addresses` | `workspace_id`、`wallet_type`、`wallet_id`、`asset_id`、`address`、`network` | F-26 白名单地址缓存 |

> **注**：`travel_rule_counterparty_profiles`（F-13）的读取路径已合并进
> `travel_rule_counterparty_directory`——出金分支1 现改为查 `findVerifiedProfile()`
> （仅采信 `source='sumsub_verified'` 的条目）。人工维护的地址簿条目**不参与**分支1 的自动合规判断，
> 这条风险边界在 `fireblocks-transaction-service.js` 中有显式注释说明。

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

**freezeStore**（冻结状态映射，`src/services/freeze-store.js`，进程内存 `Map`）

> **⚠️ v2.5 更正**：此处此前标注"重启即丢失"，已不准确。该 Map 现有持久化影子表
> `travel_rule_inbound_freezes`，`src/index.js` 启动时经 `rehydrateFreezeStore()` 重新加载。
> 内存 Map 仍是**当前请求内驱动解冻的权威来源**（影子表写入为 best-effort 不 await），
> 但映射关系本身已可跨重启存活。
>
> 重载时对每条记录注册三个 key：`fb:{fbTxnId}`（**最可靠**，保证同一 applicantId 下的多条记录
> 都能被 `findPendingByApplicantId()` 稳定枚举，不会互相覆盖）、`kytTxnId`、`app:{applicantId}`（兜底）。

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

**trHashSyncStore / counterpartyCaptureStore**（v2.3 新增，分别对应 F-12 链上哈希回传、F-13 受益人档案捕获）

> **⚠️ v2.5 更正**：两者此前均为进程内存 `Map`、重启即丢失，现已改为**数据库持久化**——
> 分别由 `tr-hash-sync-persistence-service.js` → `travel_rule_hash_sync_pending` 表、
> `counterparty-profile-capture-persistence-service.js` → `travel_rule_counterparty_capture_pending` 表承载。
> 下方数据结构描述保留作为字段说明参考。此外 F-12 的哈希回传队列 v2.5 起**出入金共用**
> （表按 `fb_txn_id` 主键，不区分方向）。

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
| ~~POST~~ | ~~`/api/fireblocks/test/outbound`~~ | **已于 2026-08-19 删除**（安全整改，见 F-09） | — |
| ~~POST~~ | ~~`/api/fireblocks/test/inbound`~~ | **已于 2026-08-19 删除**（安全整改，见 F-09） | — |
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
| POST | `/api/tr/txns/inbound` | **（v2.4 新增）** 手动创建入金 Travel Rule 交易（"After Deposit" 直接 API，`direction=in`，对应 `POST /resources/applicants/{applicantId}/kyt/txns/-/data`） | `routes/tr-routes.js` |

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

### 7.7 认证与审计（v2.5 补记，对应 F-23）

| 方法 | 路径 | 描述 | 文件 |
|------|------|------|------|
| POST | `/auth/login` | 登录（bcryptjs 校验，建立 session） | `routes/auth-routes.js` |
| POST | `/auth/logout` | 登出 | `routes/auth-routes.js` |
| GET | `/auth/me` | 查询当前登录态（未登录返回 `data:null`，不重定向） | `routes/auth-routes.js` |
| GET | `/api/audit-log` | 操作审计日志查询（支持 `userId`/`path`/`limit` 过滤） | `routes/audit-log-routes.js` |

### 7.8 运行时配置（v2.5 补记，对应 F-24）

| 方法 | 路径 | 描述 | 文件 |
|------|------|------|------|
| GET | `/api/mail-settings` | 查询当前邮件模式与真实投递方式 | `routes/mail-settings-routes.js` |
| PUT | `/api/mail-settings` | 切换 `mailtrap` / `real` 模式 | `routes/mail-settings-routes.js` |
| PUT | `/api/mail-settings/real-transport` | 切换真实模式的投递方式（`smtp` / `graph`） | `routes/mail-settings-routes.js` |
| GET | `/api/level-settings` | 查询 KYC/KYB/TR Level 与完成通知邮箱 | `routes/level-settings-routes.js` |
| PUT | `/api/level-settings` | 修改上述配置（即时生效，无需重启） | `routes/level-settings-routes.js` |

### 7.9 Sumsub 多租户凭证（v2.5 补记，对应 F-21）

| 方法 | 路径 | 描述 | 文件 |
|------|------|------|------|
| GET | `/api/tr/credentials` | 凭证列表（`appToken`/`secretKey` 均以掩码返回） | `routes/tr-routes.js` |
| POST | `/api/tr/credentials` | 新增凭证（密钥列加密入库） | `routes/tr-routes.js` |
| PATCH | `/api/tr/credentials/:id` | 修改（`secretKey`/`webhookSecret` 留空代表不修改） | `routes/tr-routes.js` |
| DELETE | `/api/tr/credentials/:id` | 删除 | `routes/tr-routes.js` |
| POST | `/api/tr/credentials/test-connectivity` | 连通性测试 | `routes/tr-routes.js` |

### 7.10 Fireblocks Workspace / 地址中间表 / 预检（v2.5 补记，对应 F-19、F-22、F-26）

| 方法 | 路径 | 描述 | 文件 |
|------|------|------|------|
| GET | `/api/fireblocks/workspaces` | Workspace 列表 | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/workspaces` | 新增 Workspace（私钥加密入库） | `routes/fireblocks-routes.js` |
| PATCH | `/api/fireblocks/workspaces/:id` | 修改 | `routes/fireblocks-routes.js` |
| DELETE | `/api/fireblocks/workspaces/:id` | 删除 | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/workspaces/:id/test-connectivity` | 连通性测试 | `routes/fireblocks-routes.js` |
| PUT | `/api/fireblocks/workspaces/:workspaceId/sumsub-binding` | 绑定该 Workspace 使用的 Sumsub 凭证 | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/workspaces/alerts` | Workspace 告警列表 | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/vault-addresses/sync` | Vault 地址中间表同步 | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/vault-addresses` | Vault 地址中间表查询 | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/vault-addresses/:id/unbind` | 解除地址与客户的绑定 | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/whitelist-addresses/sync` | 白名单地址中间表同步 | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/whitelist-addresses` | 白名单地址中间表查询 | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/vault-asset-events` | Vault `asset.added` 事件列表 | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/whitelist-wallet-events` | 白名单钱包 `asset.added` 事件列表 | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/incoming-requests` | F-19 对手方预检记录列表 | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/incoming-requests/:kytTxnId/ownership` | 确认 / 拒绝钱包归属权 | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/transaction/:txId` | 查询单笔 Fireblocks 交易 | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/freeze` | 手动冻结 | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/unfreeze` | 手动解冻 | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/transactions` | 持久化交易记录列表 | `routes/fireblocks-routes.js` |

### 7.11 v2.5 补记：`/api/tr` 与 `/api/company-clients` 新增端点

| 方法 | 路径 | 描述 |
|------|------|------|
| POST | `/api/tr/direct-submit` | 手动出金直接提交（`/resources/applicants/-/kyt/txns/-/data`，无需预建 Applicant，须显式传 `levelName`） |
| GET | `/api/tr/direct-submit/history` | 手动出金提交历史（供表单一键回填） |
| GET | `/api/tr/txns/inbound/history` | 手动入金检查提交历史 |
| POST | `/api/tr/txns/:txnId/approve` | 人工审批（GREEN） |
| POST | `/api/tr/txns/:txnId/reject` | 人工拒绝（RED） |
| POST | `/api/tr/txns/:txnId/websdk-link` | 生成 WebSDK 验证链接（F-17 on-hold 补救场景，供合规人员手动重新生成/补发） |
| GET | `/api/tr/txns/:txnId/status-history` | 该交易的完整状态变化历史（`travel_rule_status_events`） |
| POST | `/api/tr/txns/:txnId/cancel` | 取消交易 |
| PATCH | `/api/tr/txns/:txnId/hash` | 手动补录链上哈希（成功后触发 F-25 完成通知邮件） |
| POST | `/api/company-clients/import` | **导入已通过 KYB 的既有 Sumsub Applicant** 为本公司客户（跳过"调 Sumsub 创建 applicant"这一步） |
| GET | `/api/company-clients/lookup/:applicantId` | 导入前的预览确认（只读，不写入） |
| POST | `/api/company-clients/ingest` | 批量导入 |
| POST | `/api/company-clients/websdk-link` | 生成 KYB WebSDK 链接 |
| POST | `/api/company-clients/:id/refresh-kyb` | 主动刷新该客户的 KYB 审核状态 |
| POST | `/api/company-clients/:id/vaults/bind-from-cache` | 从地址中间表（F-26）批量绑定 Vault/地址 |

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

> **⚠️ v2.5 变更**：这三项已改为**数据库运行时配置**（`app_level_settings` 表，
> 由 Travel Rule 页面「TR环境配置 → Level 配置」读写，改完即时生效、无需重启）。
> 下列环境变量**仅作为数据库不可用时的兜底默认值**，业务逻辑不再直接读取，见 F-24。

| 变量名 | 默认值 | 说明 |
|--------|--------|------|
| `KYC_LEVEL_INDIVIDUAL` | `Level 1: OTC_MS 10.07.26` | 个人客户 Applicant 创建时使用的 KYC Level（兜底值） |
| `KYC_LEVEL_COMPANY` | `basic-kyb-level OTC` | 企业客户 Applicant 创建时使用的 KYB Level（兜底值） |
| `TR_LEVEL_NAME(S)` | — | Travel Rule WebSDK Level 候选列表（兜底值） |

### 8.3 邮件通知配置

> **⚠️ v2.5 变更**：邮件模式（`mailtrap` / `real`）与真实模式的投递方式（`smtp` / `graph`）
> 已改为**数据库运行时开关**（`app_mail_settings` 表，Travel Rule 页面顶部「📧 邮件模式」切换）。
> 下列环境变量只提供**凭证**，不再决定用哪一套，见 F-24。

**测试模式（Mailtrap 沙盒，所有邮件被拦截进虚拟收件箱，永不真实投递）**

| 变量名 | 说明 |
|--------|------|
| `MAILTRAP_HOST` / `MAILTRAP_PORT` / `MAILTRAP_USER` / `MAILTRAP_PASS` | Mailtrap 沙盒 SMTP 凭证 |
| `EMAIL_FROM_NAME` / `EMAIL_FROM_ADDRESS` | 发件人显示名 / 地址 |
| `DEFAULT_NOTIFY_EMAIL` | 默认通知收件人 |

**真实模式 · SMTP 投递**

| 变量名 | 说明 |
|--------|------|
| `REAL_SMTP_HOST` / `REAL_SMTP_PORT` / `REAL_SMTP_USER` / `REAL_SMTP_PASS` / `REAL_SMTP_SECURE` | 真实 SMTP 凭证（实际投递到收件人邮箱） |
| `REAL_EMAIL_FROM_NAME` / `REAL_EMAIL_FROM_ADDRESS` | 真实模式发件人 |
| `REAL_MAIL_TRANSPORT` | 数据库不可用时的兜底投递方式（`smtp` / `graph`） |

**真实模式 · Microsoft Graph 投递**（公司 M365 租户禁用 SMTP AUTH 时使用）

| 变量名 | 说明 |
|--------|------|
| `GRAPH_TENANT_ID` / `GRAPH_CLIENT_ID` / `GRAPH_CLIENT_SECRET` | Azure AD App Registration（需 Graph `Mail.Send` 应用程序权限 + 管理员同意） |
| `GRAPH_SENDER_MAILBOX` | 发信邮箱（Graph 的发件人身份由该邮箱本身决定，不像 SMTP 的 from 可自由指定）；默认复用 `REAL_EMAIL_FROM_ADDRESS` |

### 8.4 Fireblocks 配置

| 变量名 | 说明 |
|--------|------|
| `FIREBLOCKS_API_KEY` | Fireblocks REST API Key（同时用于钱包地址查询及冻结/解冻交易） |
| `FIREBLOCKS_NETWORK_TYPE` | 默认/单 Workspace 凭证是 `mainnet` 还是 `testnet`（缺省 `testnet`），决定它读写哪套资产对照表；动态添加的 Workspace 在 Workspace 管理里各自选择，见 F-28 |
| `auth/fireblocks_secret.key` | Fireblocks RSA 私钥文件（PEM 格式） |

### 8.5 数据库配置（v2.3 起非纯预留，建议配置）

| 变量名 | 说明 |
|--------|------|
| `DATABASE_URL` | PostgreSQL 连接串。**v2.5 起已从"建议配置"升级为事实必需**：登录/审计（F-23）、多租户凭证（F-21）、Workspace 凭证（F-22）、运行时配置（F-24）、冻结状态持久化均依赖数据库。多数旁路服务仍遵循 fail-open 静默降级，但**凭证类服务反其道而行——写方法直接抛错**（静默跳过会导致用错凭证，比失败更危险） |

### 8.5b 登录认证与凭证加密配置（v2.5 新增，对应 F-21～F-23）

| 变量名 | 默认值 | 说明 |
|--------|--------|------|
| `AUTH_ENABLED` | `false` | **⚠️ 默认关闭，生产必须显式设为 `true`**，否则整站开放（含凭证管理与解冻端点），见第 9 节检查项 |
| `SESSION_SECRET` | — | express-session 签名密钥，必须配置且保密 |
| `SESSION_IDLE_TIMEOUT_MINS` | `5` | 闲置自动登出分钟数（`rolling: true`，每次请求刷新） |
| `BEHIND_REVERSE_PROXY` | `false` | 是否位于反代之后；同时决定 `trust proxy` 与会话 Cookie 的 `secure` 属性 |
| `CREDENTIAL_ENCRYPTION_KEY` | — | **32 字节 hex（64 字符）**，用于 `sumsub_credentials` / `fireblocks_workspaces` 两表密钥列的 AES-256-GCM 加解密。**丢失即无法解密任何已存凭证，务必妥善备份**；未配置时加解密直接抛错，不允许明文兜底 |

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
| 数据库持久化 | 全部核心业务表已建好并接入（共 28 张，见第 6.1 节）。仅 Webhook 事件历史（`fb-event-log.js`/`tr-event-log.js`）仍为内存缓存——但按交易归类的可回溯状态历史已由 `travel_rule_status_events` 表覆盖，内存缓存现仅服务于前端实时面板 |
| ~~**冻结状态持久化**~~ | ✅ **v2.5 已完成，此项作废**。冻结状态已持久化至 `travel_rule_inbound_freezes` 表，`src/index.js` 启动时经 `rehydrateFreezeStore()` 重新加载回 `freeze-store.js` 内存 Map，冻结映射可跨重启存活。**遗留关注点**：影子表写入为 best-effort 不 await，"数据库写入失败 + 进程重启"的组合仍会丢失该条记录（资金仍在 Fireblocks 侧冻结，但本系统失去追踪）——`POST /api/fireblocks/freeze/register` 手动补登记接口是该场景的缓解手段，详见 `COMPLIANCE_REVIEW.md` D-03 |
| ~~**链上哈希回传/受益人档案捕获的内存映射持久化**~~ | ✅ **v2.5 已完成，此项作废**。已分别持久化至 `travel_rule_hash_sync_pending`、`travel_rule_counterparty_capture_pending` 两张表（F-12 的哈希回传队列 v2.5 起出入金共用） |
| **🔴 Sumsub Webhook 签名必配** | `WEBHOOK_SECRET` / `WEBHOOK_SECRET_PRODUCTION` 生产环境**必须配置**。2026-08-19 修复了签名校验的 fail-open 缺口（缺 `x-payload-digest` 头即跳过校验，详见 `COMPLIANCE_REVIEW.md` C-01）；修复后若两个 secret 均未配置，系统仍会放行并打印醒目告警（保留本地开发便利），故上线前必须确认已配置 |
| ~~**🟠 测试端点生产禁用**~~ | ✅ **2026-08-19 已处置，此项作废**：两个端点连同 CLI `npm run test:mock` 已整体删除，不再需要环境开关。删除前已确认无存活调用方（前端按钮的 `sendMockTxn` handler 在整个仓库中从未被定义）。替代方式见 F-09（`COMPLIANCE_REVIEW.md` C-03） |
| **🟠 `AUTH_ENABLED` 必须显式开启** | 默认值为 `false`（`config.js:206` 判定 `=== 'true'`），漏配即整站开放，包括凭证管理与解冻端点。上线前必须确认 `.env` 中已设 `AUTH_ENABLED=true`（`COMPLIANCE_REVIEW.md` C-04） |
| **🟠 凭证加密密钥** | `CREDENTIAL_ENCRYPTION_KEY`（32 字节 hex）必须配置且**妥善备份**——`sumsub_credentials` 与 `fireblocks_workspaces` 两表的密钥列均用它加密，丢失即无法解密任何已存凭证。未配置时加解密直接抛错（不允许明文兜底），属预期行为 |
| **🟠 nodemailer 高危漏洞** | 当前 6.10.1 存在 HIGH 级漏洞（邮件可能投递至非预期域名）。本系统通过邮件发送含客户信息的 TR 确认链接，建议上线前评估升级至 9.x（跨主版本，需回归 Mailtrap/Mailgun SMTP/Graph 三条投递路径） |
| ~~**确认链上哈希回传接口在生产账号可用**~~ | ✅ **v2.5 作废**：该 404 是端点/字段名错误导致的误诊，已于 2026-08-08 修正为 `PATCH .../data/info` + `{ paymentTxnId }`，无需 Sumsub 账号侧开通。详见 F-12 |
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
| **Sumsub Webhook 签名 fail-open**（🔴 已修复） | 请求只要**不携带** `x-payload-digest` 头即可完全跳过校验；该端点免登录开放，可伪造 `applicantKytTxnApproved` 触发已冻结入金资金的**自动解冻** | ✅ 2026-08-19 修复：配置了 secret 时缺签名头一律 403；HMAC 比较改用 `crypto.timingSafeEqual()`。两个 secret 均未配置时保留放行但打醒目告警。详见 `COMPLIANCE_REVIEW.md` C-01 |
| Webhook 签名验证绕过（通用） | 伪造交易事件触发合规流程 | Fireblocks 侧 RSA-SHA512：production 强制、sandbox 宽松；Sumsub 侧 HMAC-SHA256 强制（见上）。**⚠️ 注意**：「生产环境禁止测试接口」这条缓解措施**尚未实现**，见 C-03 |
| **Fireblocks 签名强制策略依赖业务配置**（🟠 已修复） | 判定依赖 `workspaceId → 凭证绑定` 解析出的 `envName`，解析失败即回退 `defaultEnv=sandbox` 走宽松分支。而 **`workspaceId` 是调用方可控的 payload 字段**——不带它即可完全跳过签名校验，伪造 `transaction.created` 触发真实的 TR 提交/冻结/发信；实测中一个绑定 production 凭证但凭证被停用的 workspace 也被静默降级为宽松 | ✅ 2026-08-19 修复：判据反转为「**仅当明确解析出 active sandbox 凭证才宽松**」，其余（无 workspaceId／未绑定／凭证停用／数据库不可用）一律强制验签；新增签名校验观测日志。已确认对活跃联调 workspace 零影响。详见 `COMPLIANCE_REVIEW.md` C-02 |
| **`AUTH_ENABLED` 默认关闭**（🟠，风险已接受 + 已加检测） | 漏配即整站开放，含凭证管理、Workspace 私钥、手动解冻、审计日志本身。**降级链路为两处 fail-open 叠加**：`render-env-from-secrets.sh:98` 在 Secrets 缺该键时渲染为 `false`，`config.js:206` 再把非精确 `'true'` 判为 `false`，全程无报错 | ⚠️ 2026-08-19 决定**不反转默认值**（翻转会使未显式声明该变量的环境启动失败，且 `app_users` 无默认账号，可能造成"登录墙生效但无账号可登"的静默锁死）。改为加**检测**：登录墙关闭时启动打印醒目告警，`/health` 暴露 `authEnabled` 供监控。**残余风险**：漏配仍会裸奔，只是不再无声无息。详见 `COMPLIANCE_REVIEW.md` C-04 处置记录 |
| **审计日志脱敏遗漏**（🟠 已修复） | `SENSITIVE_KEYS` 缺 `apptoken`，导致 Sumsub App Token 明文写入 `app_audit_log.request_body`（同一字段在 API 返回值中却是掩码的） | ✅ 2026-08-19 修复：补入 `apptoken`/`apitoken`/`sessionsecret`/`credentialencryptionkey`。**遗留**：黑名单机制易再遗漏，建议凭证类端点改白名单。详见 D-01 |
| **nodemailer 高危漏洞**（🟠） | 当前 6.10.1 存在 HIGH 级「邮件可能投递至非预期域名」漏洞；本系统通过邮件发送含客户 PII 的 TR 确认链接 | 升级至 9.x（跨主版本），需回归 Mailtrap / Mailgun SMTP / Graph 三条投递路径。详见 D-02 |
| **冻结影子表写入失败 + 重启**（🟡） | 影子表写入为 best-effort 不 await，两者叠加会导致该冻结记录从系统视野消失——资金仍在 Fireblocks 侧冻结，但本系统失去追踪，后续审核通过的 webhook 找不到记录，交易永久滞留 | `POST /api/fireblocks/freeze/register` 手动补登记接口作为缓解；建议增加写入失败告警通道与"内存 Map vs 影子表"一致性指标。详见 D-03 |
| 登录接口无暴力破解防护（🟡） | `/auth/login` 无限流/失败计数/账号锁定 | 密码以 bcryptjs 正确哈希存储，风险限于在线爆破；建议接入 `express-rate-limit` + 连续失败锁定。详见 C-05 |
| SDK Token 泄露 | 任何人可访问用户 TR/KYC 确认页面 | Token 有 TTL 自动过期；链接通过邮件单点发送 |
| **内存冻结状态丢失** | 服务重启导致 `freezeStore` 清空，已冻结交易无法被后续 Sumsub Webhook 自动解冻 | 提供 `POST /api/fireblocks/freeze/register` 手动恢复接口作为临时缓解；生产上线前必须落盘持久化（见第 9 节） |
| 内存事件缓存丢失 | 服务重启导致 Webhook 历史消失 | 生产环境接入 PostgreSQL 持久化 |
| 邮箱未配置 | 出金/入金 TR 邮件无法发送 | 系统打 warn 日志，流程继续；监控警报 |
| Fireblocks API 配额 | 钱包地址查询、冻结/解冻调用频率限制 | 本地缓存地址结果（当前每次重查，可优化） |
| **Sumsub 查询参数签名不匹配** | Level 名称等含括号 `()` 的字符串在 URL 编码时可能与服务端签名校验的归一化结果不一致，导致 `401 app-token-signature-mismatch` | 已在 `services/sumsub-client.js` 中实现 `strictEncode()`，对 `( ) ! * '` 等字符做严格百分号编码，与 Sumsub 侧归一化结果保持一致 |
| **Sandbox Mock 证件覆盖真实信息** | 测试人员在 WebSDK 证件采集步骤误用"生成测试证件"功能，导致审核结果显示的姓名与 Applicant 创建时传入的 `info` 不一致 | 使用真实/自制证件图片手动上传测试；或通过 API 直接提交证件图片，避免触发 Sandbox 快捷 Mock |
| **入金查重误判/漏判** | 缺少 `paymentTxnId` 时若仅按单一钱包地址查询，可能匹配到无关交易导致漏冻结；反之查重条件缺失过多又可能导致重复创建 | `findInboundTxn` 已改为：`paymentTxnId` 可用时单独判定，不可用时要求发送方钱包+受益人钱包+金额（±1）三者齐全，缺一律保守判定为未找到 |
| **分支1全自动提交误用过期/错误的受益人档案** | 受益人身份或钱包若在真实世界发生变更（如换绑钱包给另一实体），但本系统缓存的 `travel_rule_counterparty_profiles` 未同步更新，会导致分支1提交的受益人信息与实际不符 | 档案以"发送方 Applicant + 受益人钱包地址"联合唯一，钱包变更即视为新的组合、不会误命中旧档案；如受益人身份本身变更但钱包不变，需人工介入更新/清除该行 |
| ~~**链上哈希回传接口 404**~~（已解决） | 曾长期记为"需 Sumsub 账号侧开通"，实为端点与字段名双错（`.../data` + `{txnHash}`）导致的恒 404 | ✅ 2026-08-08 修正为 `PATCH .../data/info` + `{ paymentTxnId }`（commit `26359ec`），与一直正常工作的手工补录端点 `PATCH /api/tr/txns/:txnId/hash` 对齐 |
| **哈希回传失败会静默吞掉完成通知邮件**（🟡） | `notifyIfOutboundCompleted()` 与 `updateTravelRuleHash()` 在同一 try 块内且位于其后——回传失败时完成通知邮件（F-25）一并不发，合规运营侧收不到任何提示，仅 `travel_rule_hash_sync_pending` 多一行 `failed` | 失败行保留 `last_error` 供排查；建议把通知邮件移出该 try 块，或为 `status='failed'` 增加告警/重试通道 |
| **受益人档案捕获依赖 Webhook 到达顺序** | 受益人档案捕获需要 `applicantKytTxnCreated` 与 `applicantKytTxnApproved` 两个 Webhook 按序到达；若 Sumsub 未推送前者或推送顺序异常，会导致本次交易的受益人档案未被捕获（不影响本次交易本身的 TR 提交结果，仅影响"下次能否命中分支1"） | 与冻结/解冻联动共用同一套 Webhook 接收基础设施，signature 验证/重试机制一致；缺失时下次出金仍会退回分支2，不会中断流程 |

---

*文档结束 — 如有变更请更新版本号并注明修改内容*
