# Travel Rule 状态处理现状基准

**版本**：v1
**受众**：需要设计/修改出金入金各流程对 Sumsub Travel Rule 状态处理逻辑的工程师
**最后更新**：2026-08-22

---

## 目录

- [Travel Rule 状态处理现状基准](#travel-rule-状态处理现状基准)
  - [目录](#目录)
  - [1. 背景与用途](#1-背景与用途)
  - [2. `travelRuleInfo.status`（13个官方值）× 当前代码处理](#2-travelruleinfostatus13个官方值-当前代码处理)
  - [3. 顶层 Webhook `type` × 当前代码处理](#3-顶层-webhook-type-当前代码处理)
    - [3.1 KYT 交易类](#31-kyt-交易类)
    - [3.2 AML Case 类](#32-aml-case-类)
    - [3.3 `kytTxnType`（travelRule / finance）未做区分](#33-kyttxntypetravelrule--finance未做区分)
  - [4. 已确认的处理缺口清单](#4-已确认的处理缺口清单)
  - [5. 说明：顶层 `type` 与 `travelRuleInfo.status` 的关系](#5-说明顶层-type-与-travelruleinfostatus-的关系)

---

## 1. 背景与用途

本文档整理 Sumsub Travel Rule 官方状态体系（`travelRuleInfo.status` 子状态 + 顶层 webhook `type`）与本项目当前代码**实际处理情况**的对照，供后续设计/修改手动出金、自动出金、手动入金、自动入金四条流程的状态处理逻辑时作为基准参考。

内容来自 2026-08-20~22 期间对当前代码库的实地翻查 + 在 Sumsub Sandbox 环境对 `POST /api/tr/direct-submit` 手动出金面板做的一轮实测（`completed`/`awaitingCounterparty`/`unconfirmedOwnership`/`counterpartyVaspNotReachable`/`counterpartyVaspNotFound` 五个场景），代码引用精确到文件+行号，实测结论标注了验证依据，避免和"应该怎样"的规范性描述混在一起。

**本文档不包含**顶层 `type` 与 `travelRuleInfo.status` 之间的固定映射关系——已确认这种映射不是稳定的一对一关系（详见第5节），不作为设计依据。

---

## 2. `travelRuleInfo.status`（13个官方值）× 当前代码处理

| 状态 | 官方说明 | 生命周期分类 | 当前代码处理 |
|---|---|---|---|
| `awaitingCounterparty` | 对方已识别，数据已发送，等待对方响应 | 中间态 | 不单独识别这个字符串；对应的信号是顶层 `applicantKytTxnAwaitingUser` webhook，只打日志（[tr-routes.js:1095-1102](../src/routes/tr-routes.js#L1095-L1102)） |
| `onHold` | 入站消息中钱包归属已确认，等待人工审核 | 中间态 | 不单独识别；对应顶层 `applicantKytOnHold` webhook 触发的通用挂起处理 |
| `completed` | 数据交换完成 | 终态-成功 | 不单独识别；对应顶层 `applicantKytTxnApproved`，入金解冻/出金场景1发邮件 |
| `finished` | 已补充区块链交易 ID，流程关闭 | 终态-成功 | 靠人工调 `PATCH /txns/:txnId/hash` 手动推进（[tr-routes.js:902](../src/routes/tr-routes.js#L902)），触发 `sendTrCompletionEmail`（`tr-completion-notify-service.js:48`） |
| `cancelled` | 发送方决定不继续链上转账，流程关闭 | 终态-关闭 | 靠人工调 `POST /txns/:txnId/cancel`（[tr-routes.js:889](../src/routes/tr-routes.js#L889)），无专门通知 |
| `expired` | 对方在规定时间内未响应 | 终态-失败 | **全代码库零处理**——已用 `grep` 确认任何地方都没有识别这个值 |
| `unconfirmedOwnership` | 对方 VASP 表示该钱包不属于其管理 | 终态-失败 | 不单独识别 |
| `counterpartyUnconfirmedOwnership` | 收到对方关于钱包归属的否定响应（Expression Attributes 变体） | 终态-失败 | 不单独识别 |
| `counterpartyMismatchedData` | 对方核验数据后报告不匹配 | 终态-失败 | 不单独识别 |
| `counterpartyVaspNotFound` | 无法识别对方 VASP，或目标为无托管钱包 | 终态-失败 | 不单独识别；仅用于前端展示（`recordTravelRuleOutcome()`，[freeze-coordinator-service.js:116-142](../src/services/freeze-coordinator-service.js#L116-L142)，且仅入金+freeze-store命中才记）。**实测**：手动出金 Step 2/3/5 三次实测该状态均通过 `applicantKytOnHold` 到达，且带 `scoringResult.applicantActions` |
| `counterpartyVaspNotReachable` | 对方 VASP 已识别但无法通过支持协议联系 | 终态-失败 | 同上，仅展示。**实测**：手动出金 Step 4 实测该状态通过 `applicantKytTxnApproved` 到达（命中规则 `action:score`，未进 onHold） |
| `counterpartyVaspGeneralDecline` | 对方明确拒绝该交易 | 终态-失败 | 不单独识别 |
| `notEnoughCounterpartyData` | 关于交易对方的信息不足，无法继续数据交换 | 终态-失败 | 不单独识别 |

**当前处理现状总结**：这 13 个子状态里，代码只对 `finished`/`cancelled` 有专门的手动推进入口，其余全部不做字符串级别的识别和分支——所有业务决策（解冻/通知/SDK兜底）只看顶层 webhook `type`，子状态最多只在入金+已冻结记录的场景下被记下来做展示，出金场景下连展示都没有。

---

## 3. 顶层 Webhook `type` × 当前代码处理

### 3.1 KYT 交易类

| `type` | 官方触发时机 | 当前代码处理 |
|---|---|---|
| `applicantKytTxnCreated` | 交易创建成功 | `trHashSync.handleApplicantKytTxnCreatedWebhook()` + `counterpartyCapture.handleApplicantKytTxnCreatedWebhook()` + `freezeCoordinator.handleApplicantKytTxnCreatedWebhook()`（补绑kytTxnId）+ `incomingTransfer.handleApplicantKytTxnCreated()`（[incoming-transfer-service.js:73-133](../src/services/incoming-transfer-service.js#L73-L133)，**无方向判断，出金交易也会被误登记进入金预检队列**，见第4节） |
| `applicantKytTxnApproved` | 交易审核通过（GREEN） | `freezeCoordinator.handleTrStatusChange()`（解冻，仅入金freeze-store命中）+ `recordTravelRuleOutcome()`（展示，同样仅入金命中）+ `incomingTransfer.handleApprovalOutcome()`（仅更新DB状态，无通知）+ `companyOutboundService.handleKytOutcome()`（[company-outbound-service.js:248-292](../src/services/company-outbound-service.js#L248-L292)，**仅出金场景1**发结果邮件，通用分支1/2未登记客户查不到`automation_events`，无通知）+ tr_status回填 + `counterpartyCapture.handleApplicantKytTxnApprovedWebhook()` |
| `applicantKytTxnRejected` | 交易审核拒绝（RED） | 与 Approved 共用同一分支（[tr-routes.js:1024](../src/routes/tr-routes.js#L1024)），处理逻辑相同；**从不触发 `trySdkInitLink()`**，没有"拒绝后退回SDK自申报"的路径 |
| `applicantKytTxnReviewed` | 原本onHold的交易人工审核完成，即将出结果 | ❌ 代码里没有监听这个 type |
| `applicantKytTxnDeleted` | 交易及相关信息被删除 | ❌ 代码里没有监听这个 type |
| `applicantKytOnHold` | 交易被规则触发，进入人工审核队列 | `freezeCoordinator.handleTrStatusChange()`（保持冻结）+ `recordTravelRuleOutcome()`（展示）+ `incomingTransfer.handleOnHold()`（仅更新DB状态）+ `unhostedWalletService.handleOnHold()`（[unhosted-wallet-service.js:241-388](../src/services/unhosted-wallet-service.js#L241-L388)，**唯一**会查 applicantAction/生成SDK链接/发邮件的地方，前提是 `resolveRecipient()` 三条路径之一能解析到通知邮箱——见 [unhosted-wallet-service.js:113-142](../src/services/unhosted-wallet-service.js#L113-L142)） |
| `applicantKytTxnAwaitingUser` | 交易状态变为等待用户操作 | 仅打日志 + `recordTravelRuleOutcome()`（展示，仅入金freeze-store命中才记）；**不区分 `kytTxnType`**（见3.3） |
| `applicantKytTxnDataChanged` | 交易数据被服务enrich，钱包归属已确认，信息已解密 | `incomingTransfer.handleDataChanged()`（[incoming-transfer-service.js:143-156](../src/services/incoming-transfer-service.js#L143-L156)，刷新预检记录快照，不触发状态跳转） |

### 3.2 AML Case 类

| `type` | 官方触发时机 | 当前代码处理 |
|---|---|---|
| `amlCaseApproved` | AML案例审核通过 | ❌ 代码里没有监听 |
| `amlCaseRejected` | AML案例审核拒绝 | ❌ 代码里没有监听 |
| `amlCaseOnHold` | AML案例待审核 | ❌ 代码里没有监听 |

### 3.3 `kytTxnType`（travelRule / finance）未做区分

官方文档指出 `applicantKytTxnAwaitingUser` 在 `kytTxnType=travelRule`（等对方VASP响应）和 `kytTxnType=finance`（等我方用户完成liveness/questionnaire/payment source等额外验证）下含义完全不同，后续处理路径也不同。**已用 `grep` 确认整个代码库从未读取过 `kytTxnType` 字段**——所有 webhook 处理都不区分它是哪种类型，统一按 Travel Rule 语义处理。

**待确认事项**：这个 Sumsub 账号/clientId 除 Travel Rule 外是否还会产生 `finance` 类型的 KYT 事件？如果确认不会，这条只是文档存档说明；如果可能会，是一个需要后续修复的缺口。

---

## 4. 已确认的处理缺口清单

按发现顺序汇总（均已在代码中定位到具体位置，非推测）：

1. **`expired` 子状态全代码库零处理**——四个流程（手动/自动出金、手动/自动入金）共同缺口。
2. **入金侧一旦 Rejected/冻结、或对手方预检被人工拒绝，零通知**——`incoming-transfer-service.js` 全文件没有任何 `notify.*` 调用；`freeze-coordinator-service.js` 保持冻结但不告警。资金冻结后完全依赖人工主动巡查界面才能发现。
3. **通用出金分支1/2（未登记客户）的 Approved/Rejected 结果无任何通知**——`fireblocks-transaction-service.js` 的分支1/2从不写入 `automation_events` 表，`companyOutboundService.handleKytOutcome()` 查不到匹配记录直接 return。只有"已登记本公司客户"（场景1）才有完整的结果邮件闭环。
4. **两个手动测试面板（direct-submit / 入金检查StepB）提交后的最终结果完全不追踪**——不产生真实 Fireblocks 交易，进不了 freeze-store，`recordTravelRuleOutcome`/`handleTrStatusChange` 全部 no-op。
5. **`incoming-transfer-service.js` 的 `isSelfInitiated()` 判断不看 `direction` 字段**（[incoming-transfer-service.js:34-38](../src/services/incoming-transfer-service.js#L34-L38)），只看 freeze-store 有没有对应记录——出金交易从不写 freeze-store，导致任何不经过 freeze-store 的出金测试/交易都会被误判为"对手方主动发起的入金预检"，登记进 `travel_rule_incoming_requests` 表。已实测复现（Step 2/3/4/5 均触发）。
6. **`applicantKytTxnRejected` 从不触发 `trySdkInitLink()` 或任何形式的"重试/自申报"兜底**——`trySdkInitLink()`/`tryActionBasedLink()` 只挂在 `applicantKytOnHold` 上，Rejected 走的是完全独立、纯终态化的处理分支。
7. **`applicantKytTxnReviewed`/`applicantKytTxnDeleted` 以及全部 3 个 AML Case webhook 类型，代码里都没有监听**。
8. **`onHold` 自动补救邮件能否发出，依赖 `resolveRecipient()` 三条路径能否命中**——不是所有分支都保证能解析到通知邮箱，命中与否带一定偶然性（详见 [unhosted-wallet-service.js:113-142](../src/services/unhosted-wallet-service.js#L113-L142)）。

---

## 5. 说明：顶层 `type` 与 `travelRuleInfo.status` 的关系

**本文档不记录二者的固定映射表**，原因是已实测确认这种映射不稳定：

- `applicantKytOnHold`（type）实测三次都对应 `travelRuleInfo.status = counterpartyVaspNotFound`，而非官方定义里"入站消息中钱包归属已确认"对应的字面值 `onHold`。
- `counterpartyVaspNotReachable`（status）实测通过 `applicantKytTxnApproved`（type）到达，而不是常见推测的 `applicantKytTxnRejected`。

更准确的理解：**顶层 `type` 反映 Sumsub 规则引擎命中规则后的判定动作**（`matchedRules[].action`：`score`/`onHold`/`reject`/`awaitUser` 等），**子状态反映具体原因**——二者是两个独立维度，由命中的具体规则的 `action` 配置决定，不是子状态本身决定 type。同一个子状态在不同规则严重度配置下可以走出完全不同的顶层 type。设计状态处理逻辑时应分别针对这两个维度设计，不要假设某个子状态必然对应某个固定的顶层 type。

若后续需要更完整的映射证据，可以针对 `applicantKytTxnRejected` 单独补测（本轮测试未实际触发过 Rejected），届时可补充实测数据到本文档。
