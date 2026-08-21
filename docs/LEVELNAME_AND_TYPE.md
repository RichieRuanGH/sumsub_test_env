# `levelName` 与 `type: 'travelRule'` 的区别

**版本**：v1
**受众**：需要理解/修改 Travel Rule 提交逻辑的工程师
**最后更新**：2026-08-19

---

## 目录

- [`levelName` 与 `type: 'travelRule'` 的区别](#levelname-与-type-travelrule-的区别)
  - [目录](#目录)
  - [1. 背景](#1-背景)
  - [2. 一句话结论](#2-一句话结论)
  - [3. 机制 A：`levelName`（选 WebSDK 用哪套 Level 配置）](#3-机制-alevelname选-websdk-用哪套-level-配置)
  - [4. 机制 B：`type: 'travelRule'` + 专属端点（告诉 Sumsub 这是 TR 提交）](#4-机制-btype-travelrule--专属端点告诉-sumsub-这是-tr-提交)
  - [5. 混合情形：手动直接提交面板的通配符路径](#5-混合情形手动直接提交面板的通配符路径)
  - [6. 容易搞混的另一套 `levelName`：KYC/KYB](#6-容易搞混的另一套-levelnamekyckyb)
  - [7. 速查表](#7-速查表)

---

## 1. 背景

这套系统里"提交给 Sumsub 让它跑 Travel Rule 检查"有两条完全不同的路径：一条走 WebSDK（用户在前端页面完成信息填写），一条是后端直接把完整的发送方/受益人身份提交给 Sumsub（跳过 SDK，全自动）。两条路径分别依赖两个不同的字段来"起作用"——`levelName` 和 `type: 'travelRule'`——很容易被误认为是同一件事的两种叫法。它们不是。这份文档把两者的职责、触发点、代码位置分开说清楚，供后续排查/改动时查阅。

## 2. 一句话结论

- **`levelName`** 回答的是"用哪套 Level/问卷配置来跑这次 Sumsub 交互"——只在**需要 Sumsub 发起一次 WebSDK 会话，或需要 Sumsub 隐式创建一个新 Applicant** 时才有意义。
- **`type: 'travelRule'` + `/resources/applicants/{id}/kyt/txns/-/data` 这个专属端点**才是真正告诉 Sumsub"这次提交是一条 Travel Rule 数据交换记录，不是别的"的信号——不管走不走 WebSDK，只要是提交 KYT 记录，靠的都是这个字段 + 端点组合，不是 `levelName`。

## 3. 机制 A：`levelName`（选 WebSDK 用哪套 Level 配置）

所有用到 `levelName` 的调用，打的都是 `POST /resources/tr/sdk/init`（或衍生的 permalink / websdk-link 端点），本质是**发起一次 WebSDK 会话**。`levelName` 告诉 Sumsub"用这个 Level 的问卷/规则配置来跑这次交互"——Sumsub 后台必须把这个 Level 配置成 Travel Rule 类型，流程才跑得起来；配错 Level（比如传了个 KYC-only 的 Level）流程会跑偏或直接报错。

| 触发点 | 代码位置 | 说明 |
|---|---|---|
| 出金分支2（WebSDK 收集） | `modules/src/travel-rule/travel-rule.service.js:96`（`initWebSDKToken`） | 被 `src/services/fireblocks-transaction-service.js:727`、`src/services/company-outbound-service.js:196` 调用 |
| 入金 WebSDK 降级 | `modules/src/travel-rule/travel-rule.service.js:421`（`initInboundWebSDK`） | 被 `fireblocks-transaction-service.js:545`、`src/routes/tr-routes.js:613`（入金检查 Step B 未命中地址簿时）调用 |
| `POST /api/tr/init/out` | `src/routes/tr-routes.js:277` | 手动/后台触发出金 WebSDK |
| `POST /api/tr/init/in` | `src/routes/tr-routes.js:433` | 手动触发入金 WebSDK |
| on-hold 补救兜底链接 | `src/services/unhosted-wallet-service.js:221`（`trySdkInitLink`） | 找不到 `applicantAction` 时的通用确认链接（见 `docs/SCENARIOS.md` §3.7） |
| `POST /api/tr/txns/:txnId/websdk-link` | `src/routes/tr-routes.js:838` | 优先用 `applicantAction` 回传的 level，查不到才退回这个默认值 |

所有这些取值最终都走 `src/services/level-settings-service.js` 的 `getTrLevelName()`——数据库 `app_level_settings` 表运行时配置（Travel Rule 页面「Level 配置」可改），首项默认值是 `travel-rule-sdk`；`src/config.js:69` 的同名常量只是数据库不可用时的兜底默认值，业务逻辑不直接读它。

## 4. 机制 B：`type: 'travelRule'` + 专属端点（告诉 Sumsub 这是 TR 提交）

这些是**直接提交 KYT 记录**，不经过 WebSDK，因此根本不需要（也不传）`levelName`——因为这条路径要么用的是已存在的 Applicant（早就有 Level 了），要么本身就不涉及"选哪个 Level 问卷"这件事。真正标识"这是 Travel Rule"的是请求体里的 `type: 'travelRule'` 字段，配合 `POST /resources/applicants/{applicantId}/kyt/txns/-/data` 这个专属端点本身。

| 触发点 | 代码位置 | 端点 |
|---|---|---|
| 出金分支1（全自动） | `modules/src/travel-rule/travel-rule.service.js:40-87`（`submitTravelRuleAutomated`） | `POST /resources/applicants/{applicantId}/kyt/txns/-/data` |
| 入金 After Deposit 直接提交 | `modules/src/travel-rule/travel-rule.service.js:255-382`（`createInboundTravelRule`） | 同上端点，`info.direction: 'in'` |
| 手动出金直接提交（已知 `applicantId` 时） | `src/services/direct-submission-service.js:76-92`（`buildRequestBody`） | 同上端点（见第 5 节的例外情形） |

三处的请求体结构基本一致：`{ txnId, type: 'travelRule', applicant, counterparty, info: { direction, amount, currencyCode, ... }, txnDate }`，不含 `levelName` 字段。

## 5. 混合情形：手动直接提交面板的通配符路径

`direct-submission-service.js:146-149` 是唯一一处两套机制交叉的地方。手动直接提交面板（`POST /api/tr/direct-submit`）如果发送方**没有**预先登记的 `applicantId`（纯手动输入场景），会走通配符路径：

```
POST /resources/applicants/-/kyt/txns/-/data?levelName=<...>
```

这里 `levelName` 是作为**查询参数**出现的，原因不是"标识这是 TR"——那件事仍然由 body 里的 `type: 'travelRule'` 负责——而是因为 Sumsub 要**隐式创建一个新 Applicant**，必须知道套用哪个 Level。一旦 `applicantId` 已知（比如从"本公司客户"下拉框选的，已有 Sumsub Applicant），就切回 `/resources/applicants/{applicantId}/kyt/txns/-/data`，不再需要 `levelName`——已存在的 Applicant 早就有 Level 了。

```js
// src/services/direct-submission-service.js
const levelName = params.levelName || await levelSettings.getTrLevelName();
const path = applicantId
  ? `/resources/applicants/${encodeURIComponent(applicantId)}/kyt/txns/-/data`
  : `/resources/applicants/-/kyt/txns/-/data?levelName=${encodeURIComponent(levelName)}`;
```

请求体（`buildRequestBody()`）在两条路径下完全一样，都带 `type: 'travelRule'`——`levelName` 只影响要不要拼这个查询参数，不影响请求体内容。

## 6. 容易搞混的另一套 `levelName`：KYC/KYB

**这套系统里还有一个完全独立、只是恰好同名的 `levelName`**：创建 Sumsub Applicant（身份核验，不是 Travel Rule）时用的 KYC/KYB Level：

| 变量 | 默认值 | 用途 |
|---|---|---|
| `KYC_LEVEL_INDIVIDUAL` | `Level 1: OTC_MS 10.07.26` | 个人客户创建 Applicant 时的 KYC Level |
| `KYC_LEVEL_COMPANY` | `basic-kyb-level OTC` | 企业客户创建 Applicant 时的 KYB Level |

代码位置：`src/services/applicant-service.js`、`modules/src/applicant/applicant.service.js`（`getOrCreateApplicant()`），对应端点 `POST /resources/applicants?levelName=`。这两个值和 `TR_LEVEL_NAME`（本文档第 3 节的 `travel-rule-sdk`）通过 `level-settings-service.js` 分别独立配置、互不影响——修改其中一个不会波及另一个。排查问题时如果看到 `levelName` 报错，先确认是这套 KYC/KYB 的还是第 3 节 Travel Rule WebSDK 的，两者对应的是 Sumsub Dashboard 里完全不同的 Level 配置。

## 7. 速查表

| 问题 | 答案 |
|---|---|
| 这次调用会不会打开一个 WebSDK 会话？ | 会 → 需要 `levelName`（第 3 节）；不会（直接提交 KYT）→ 不需要，靠 `type: 'travelRule'`（第 4 节） |
| 端点是 `/resources/tr/sdk/init` 还是 `/resources/applicants/.../kyt/txns/-/data`？ | 前者用 `levelName`；后者用 `type: 'travelRule'`，`levelName` 只在 Applicant 未知（通配符 `-`）时才出现，且是查询参数不是 body 字段 |
| 报错信息里的 `levelName` 到底是 TR 的还是 KYC/KYB 的？ | 看端点：`accessTokens/sdk` 或 `applicants?levelName=` → KYC/KYB（第 6 节）；`tr/sdk/init` 或 `kyt/txns` 相关 → Travel Rule（第 3/4/5 节） |
| 想改默认的 Travel Rule Level？ | Travel Rule 页面「Level 配置」，或直接改 `app_level_settings` 表；`.env` 里的 `TR_LEVEL_NAME` 只是数据库不可用时的兜底 |
