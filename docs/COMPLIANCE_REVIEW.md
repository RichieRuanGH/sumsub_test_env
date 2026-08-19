# 合规与开发审查报告

**项目**：Fireblocks × Sumsub Travel Rule 合规集成平台
**审查日期**：2026-08-19
**审查范围**：`src/`、`modules/src/`、`docker/`（迁移与表结构）、`docs/`
**基线提交**：`f214a4b`（main）
**审查人**：Claude（AI 代码审查），复核人：Richie Ruan

---

## 0. 结论摘要

本轮审查覆盖两个层面：**合规控制有效性**（签名校验、冻结/解冻闭环、数据留痕、凭证隔离）与
**开发质量**（脱敏、依赖安全、文档一致性）。

| 严重度 | 数量 | 状态 |
|--------|------|------|
| 🔴 严重（Critical） | 1 | ✅ 本轮已修复 |
| 🟠 高（High） | 4 | 3 已处置 / 1 风险已接受（加检测）|
| 🟡 中（Medium） | 4 | 待决策 |
| 📘 文档漂移 | 6 类 | ✅ PRD 已同步至 v2.5 |

**最重要的一条**：`/api/tr/webhook` 的 Sumsub 签名校验此前存在 fail-open 缺口——请求只要
**不携带** `x-payload-digest` 头就会完全跳过校验。该端点免登录开放，攻击者可据此伪造
`applicantKytTxnApproved` 事件，触发已冻结入金资金的自动解冻。**已在本轮修复**（C-01）。

---

## 1. 合规层面发现

### 🔴 C-01 Sumsub Webhook 签名校验 fail-open（已修复）

| 项目 | 内容 |
|------|------|
| **位置** | `src/webhooks/sumsub-signature.js:15`、`src/routes/tr-routes.js:955` |
| **严重度** | 🔴 严重 |
| **状态** | ✅ 2026-08-19 已修复 |

**问题描述**

修复前的两处逻辑叠加形成了一个完整的绕过路径：

```js
// webhooks/sumsub-signature.js（修复前）
function verifySumsubSignature(rawBody, signature, secret) {
  if (!secret || !signature) return true;   // ← 缺签名头即视为"验证通过"
  ...
}

// routes/tr-routes.js（修复前）
if (uniqueSecrets.length && sig) {          // ← sig 为空时整段校验被跳过
  const verified = uniqueSecrets.some(...);
  if (!verified) return res.status(403)...;
}
// 无 else 分支 → 直接落入业务处理
```

`/api/tr/webhook` 同时位于 `src/middleware/auth-middleware.js:26` 的 `EXEMPT_PATHS` 免登录白名单中
（这本身是正确设计——外部 webhook 无法携带浏览器 session，理应以签名而非会话认证）。
两者叠加的结果是：**签名是该端点唯一的认证手段，而这个手段可以通过省略请求头来关闭**。

**攻击路径（可复现）**

```bash
# 无需任何凭证、无需登录
curl -X POST https://<host>/api/tr/webhook \
  -H 'Content-Type: application/json' \
  -d '{"type":"applicantKytTxnApproved","kytTxnId":"<目标KYT记录ID>","applicantId":"<applicantId>"}'
# 注意：故意不带 x-payload-digest 头
```

请求进入 `freeze-coordinator-service.js` 的 `handleTrStatusChange()`，若 `kytTxnId` 命中
`freeze-store.js` 中的活跃冻结记录，将调用 Fireblocks `POST /v1/transactions/{txId}/unfreeze`
**解冻一笔尚未通过合规核查的入金交易**。

**合规影响**

这直接击穿了本系统的核心合规控制。PRD §1.3 的 KPI 承诺「Webhook 签名验证覆盖率 100%（杜绝伪造事件）」
与 §10 风险表的「RSA-SHA512 / HMAC-SHA256 强制验证」在 Sumsub 侧均未真正成立。
按 FATF R.16 的控制目标，"受益人 VASP 在合规核查完成前冻结资金"是本系统存在的理由，
而该缺口允许外部未认证方任意解除这一冻结。

**修复内容**

1. `sumsub-signature.js`：区分「未配置 secret」（返回 `true`，由调用方显式决策并打日志）与
   「配置了 secret 但请求无签名头」（返回 `false`）。同时把 `expected === signature` 的
   逐字节短路比较换成 `crypto.timingSafeEqual()` 定长恒时比较。
2. `tr-routes.js`：`if (uniqueSecrets.length && sig)` → `if (uniqueSecrets.length)`，
   内部对 `!sig` 显式返回 403；补 `else` 分支，在两个全局 secret 都未配置时打印醒目告警，
   保留本地开发的放行行为但不再静默。

**验证**

```
PASS | 有效签名 → true
PASS | 错误签名 → false
PASS | 缺签名头(配了secret) → false      ← 修复前为 true
PASS | 空字符串签名 → false
PASS | 未配置secret → true(调用方决定)
PASS | 等长错误签名 → false
```

**遗留建议**：生产环境应确保 `WEBHOOK_SECRET` / `WEBHOOK_SECRET_PRODUCTION` 必配。
可考虑在启动时对 `NODE_ENV=production` 且 secret 为空的情况直接 fail-fast，
而不是依赖运行时告警（见 C-04）。

---

### 🟠 C-02 Fireblocks 签名强制策略依赖 workspace 绑定解析（已修复）

| 项目 | 内容 |
|------|------|
| **位置** | `src/routes/fireblocks-routes.js`（签名校验分支）、`src/config.js:79`（`defaultEnv`） |
| **严重度** | 🟠 高 |
| **状态** | ✅ 2026-08-19 已修复 |

**问题描述**

`/api/fireblocks/webhook` 是唯一对外暴露、无需登录的接口。签名要求原本分两档：

```js
const envName = boundCred ? boundCred.env : config.sumsub.defaultEnv;   // defaultEnv = 'sandbox'
if (envName === 'production') { /* 严格：缺签名/无效 → 拒绝 */ }
else if (signature)          { /* 宽松：有签名才验 */ }
else                         { /* 宽松：无签名 → 放行 */ }
```

设计本身正确，但 **`envName` 由一次业务配置表查询得出**：
`workspaceId` → `fireblocks_workspace_sumsub_bindings` → `sumsub_credentials.env`。
`resolveForWorkspace()` 在下列任一情况返回 `null`，一律回退 `defaultEnv='sandbox'` → **宽松放行**：

| 触发条件 | 说明 |
|---------|------|
| payload 未携带 `workspaceId` | **该字段完全由请求方提供** —— 攻击者只要不带它就必然落入 sandbox 档，**完全跳过签名校验**（主要绕过路径） |
| 该 workspace 未绑定凭证 | 新建生产 Workspace 后忘记绑定即触发 |
| 绑定的凭证被停用 | 查询带 `c.is_active = true` 过滤 |
| 数据库未配置/不可用 | — |

即：**一个安全控制的强度，取决于一张业务配置表是否被正确填写。**

**攻击路径**

```bash
# 无需凭证、无需登录、无需签名
curl -X POST https://<host>/api/fireblocks/webhook \
  -H 'Content-Type: application/json' \
  -d '{"eventType":"transaction.created","resourceId":"...","data":{...}}'
# 关键：既不带 fireblocks-signature 头，也不带 workspaceId
```

伪造事件进入 `handleTransactionCreated()` —— 与已删除的 `/test/inbound`（C-03）**完全同一条链路**：
真实 Sumsub TR 记录创建、真实 Fireblocks 冻结调用、真实邮件发送。C-03 是登录态内部风险，
本条则是**未认证的外部风险**。

与 C-01 属同一模式：C-01 靠省略 `x-payload-digest` 头关闭校验，本条靠省略 `workspaceId` 字段关闭校验，
根因都是"无从判断"被当作"判断为安全"。

**生产数据实证（2026-08-19 只读查询）**

问题在当时的真实配置中已经存在，非理论推演：

| Workspace | 绑定凭证 | `is_active` | `resolveForWorkspace()` | 实际签名档位 |
|-----------|---------|-------------|------------------------|-------------|
| `d50eaaa8` FB-MEL-CERT-Richie Ruan | sandbox | `t` | `sandbox` | 宽松（正确） |
| `df6ddfac` CloudTech-Staging | **production** | **`f`** | **`NULL`** | **宽松（错误）** |

`CloudTech-Staging` 明确绑定的是 production 凭证，却因该凭证被停用而解析失败，
被当作 sandbox 宽松处理。

**修复内容**

判据反转为「**只有能明确解析出一条 active 的 sandbox 凭证时才宽松**」，其余一律强制验签：

```js
const isKnownSandbox = !!boundCred && boundCred.env === 'sandbox';
if (!isKnownSandbox) { /* 强制验签，缺失或无效一律拒绝 */ }
```

「解析不出来」由「当作 sandbox → 放行」改为「无法确认安全 → 从严」。
同时新增一行观测日志，完整记录 `workspaceId` / 解析到的凭证 / 判定档位 / 签名状态。

未引入 `FIREBLOCKS_REQUIRE_SIGNATURE` 全局开关（评估后认为非必需）：绕过路径已由上述反转堵死；
且后续测试会为 workspace 与 Sumsub 凭证配齐对应凭证与检查，"什么都没配上却放行"的场景本就不应保留。
若将来需要额外保险，建议做成**单向加严**（仅认 `=== 'true'`，不提供关闭语义），
避免重蹈 C-04 那类"漏配即静默降级"的覆辙。

**影响评估（修复前完成，确认不影响联调）**

| Workspace | 真实 webhook 量 | 最近活动 | 修复后 |
|-----------|----------------|---------|--------|
| `d50eaaa8`（日常联调） | 24 条 | 2026-08-18 | **宽松，不变 —— 零影响** |
| `df6ddfac` | 1 条 | 2026-08-06（13 天前） | 严格（本就该严格） |

另：`travel_rule_fireblocks_transactions` 中 `source='mock'` 的记录最后停留在 2026-08-08，
`source='real'` 活跃至 2026-08-18 —— 佐证 C-03 删除模拟端点未影响任何在用流程。

**验证**

```
场景                                        修复前   修复后
d50eaaa8 FB-MEL-CERT（活跃联调）              宽松     宽松      ← 联调不受影响
df6ddfac CloudTech-Staging（prod凭证停用）     宽松     严格
payload 无 workspaceId（攻击者可控）           宽松     严格      ← 绕过路径已堵死
数据库不可用                                 宽松     严格
production 凭证启用后                         严格     严格
```

服务启动正常，`/health` 200，受保护端点仍返回 401。

> **未执行渗透验证**：未实际构造无签名请求打到 `/api/fireblocks/webhook`，因该路径会触发真实的
> Sumsub 记录创建、Fireblocks 冻结与邮件发送。上述判定表由 `config.js` 与 `fireblocks-routes.js`
> 两处逻辑抽出单独运行得出，无副作用。

**遗留观察项**：真实 webhook **是否携带签名头**目前无历史数据可查（容器日志已滚动）。
新增的观测日志运行一两天即可确认；若发现签名被 ngrok/反代剥离，需在生产切换前解决。

---

### 🟠 C-03 测试端点未在生产禁用（已整体移除）

| 项目 | 内容 |
|------|------|
| **原位置** | `src/routes/fireblocks-routes.js`（`/test/outbound`、`/test/inbound`）、`scripts/test-mock-tr.js` |
| **严重度** | 🟠 高 |
| **状态** | ✅ 2026-08-19 **已处置——两个端点连同 CLI 整体删除** |

**问题描述**

PRD §10 风险表把「生产环境禁止测试接口」列为签名绕过风险的缓解措施之一，
但代码中**不存在任何环境判断**。这两个端点仅受登录墙保护（不在 `EXEMPT_PATHS` 中，
故 `AUTH_ENABLED=true` 时需登录）。

它们名为"模拟测试"，实际调用的是与真实 webhook 完全相同的 `handleTransactionCreated()`，
且 `mockData` 的每个字段都直接取自 `req.body`，因此产生的全部是**真实副作用**：

| 副作用 | 说明 |
|--------|------|
| 创建 Sumsub Travel Rule 记录 | 若 workspace 绑定 production 凭证，即写入**生产账号** |
| 调用 Fireblocks 冻结 API | **交易 ID 来自 `req.body.txnId`** —— 调用方可指定任意一笔真实客户交易将其冻结 |
| 发送邮件 | 收件人来自 `req.body.email`，可发往任意地址，内容含 Sumsub WebSDK 链接 |

其中第二条最尖锐：`POST /test/inbound {"txnId":"<真实交易ID>","workspaceId":"<生产ws>"}`
即可冻结一笔与测试完全无关的真实客户交易。

**处置：整体删除（而非加环境开关）**

删除前已逐项确认存活调用方：

| 引用点 | 状态 |
|--------|------|
| `public/travel-rule-console.html:1068/1096` 两个按钮 | **死代码** —— `onclick="sendMockTxn(...)"`，而 `sendMockTxn` 在整个仓库中**从未被定义**，点击即 `ReferenceError`（应为控制台页改版时未移植 handler 所致） |
| `scripts/test-mock-tr.js:91` | 唯一真实调用方，仅调用 `/test/outbound` |
| `/test/inbound` | **零调用方** |
| 其余匹配 | 全部为注释与文档 |

已确认无其它依赖：`source='mock'` 这一取值仅在这两个端点内部使用，前端无任何展示/过滤逻辑
依赖它；两张卡片内的表单元素 ID（`fb-*` / `fbi-*`）也未被任何 JS 引用。

选择删除而非加开关的理由：唯一使用者是开发 CLI，而项目已具备三条不绕过签名校验、
也不接受调用方指定 Fireblocks 交易 ID 的替代路径（见下）。保留一个"仅在非生产可用"的旁路，
仍需长期维护该开关的正确性，收益不足以抵消其风险面。

**替代方式**

- 从 Fireblocks 侧重发 webhook —— 保留完整签名校验路径，最贴近真实
- `POST /api/tr/direct-submit` —— 手动出金直接提交
- `POST /api/tr/txns/inbound` —— 手动入金检查 Step B

**删除清单**

| 文件 | 改动 |
|------|------|
| `src/routes/fireblocks-routes.js` | 删除两个路由（123 行）；更新 3 处引用它们的注释；文件末尾新增移除说明（含原因、确认过程与替代方式） |
| `scripts/test-mock-tr.js` | 整文件删除（166 行） |
| `package.json` | 删除 `test:mock` / `test:mock:email` / `test:mock:branch1` 三个 script |
| `public/travel-rule-console.html` | 删除两张死按钮卡片（52 行） |
| `README.md` / `README_EN.md` | 移除命令示例，替换为移除说明 + 替代方式 |
| `docs/PRD.md` / `docs/PRD_EN.md` | F-09、7.1 API 表、F-27、第 9 节检查项同步标注 |

**验证**（2026-08-19，服务实测）：

```
POST /api/fireblocks/test/outbound       → 404  （已删除）
POST /api/fireblocks/test/inbound        → 404  （已删除）
GET  /health                             → 200  （未受影响）
GET  /api/fireblocks/webhook/recent      → 200  （未受影响）
POST /api/fireblocks/resend-email        → 404  （路由健在，404 来自其自身业务逻辑：事件日志为空）
GET  /travel-rule-console.html           → 200  （页面结构完整，无 sendMockTxn 残留）
启动日志无异常；node --check 全部通过
```

---

### 🟠 C-04 `AUTH_ENABLED` 默认 false（fail-open 部署默认值）

| 项目 | 内容 |
|------|------|
| **位置** | `src/config.js:206`、`scripts/render-env-from-secrets.sh:98`、`src/index.js`（告警） |
| **严重度** | 🟠 高 |
| **状态** | ⚠️ 2026-08-19 **部分处置**：已加启动告警 + `/health` 暴露 `authEnabled`；**默认值经评估后决定不变更**（详见下方「处置记录」） |

登录墙默认关闭，必须显式设置 `AUTH_ENABLED=true` 才生效。任何漏配该变量的部署将**完全开放**，
包括：

- `POST /api/tr/credentials` — 读写 Sumsub 多租户凭证
- `POST /api/fireblocks/workspaces` — 读写 Fireblocks 私钥
- `POST /api/fireblocks/unfreeze` — 直接解冻任意交易
- `GET /api/audit-log` — 审计日志本身

`src/index.js:47` 的注释说明了这一默认值的动机（避免未配置 `DATABASE_URL` 的部署因
`connect-pg-simple` 连接池而崩溃），动机合理，但**安全默认值应当是"开"而非"关"**。

**补充发现（2026-08-19 深入排查）：这不是单点 fail-open，而是两处叠加**

生产 `.env` 并非手写，而是由 `scripts/render-env-from-secrets.sh` 从 Secrets Manager 渲染：

```bash
AUTH_ENABLED="$(json_get "$SETTINGS_JSON" AUTH_ENABLED)"   # 第 63 行：取不到返回空串
...
AUTH_ENABLED="${AUTH_ENABLED:-false}"                       # 第 98 行：空串 → false
```

完整降级链路：

| 环节 | 缺省行为 |
|------|---------|
| Secrets 的 `APP_SETTINGS` JSON 缺 `AUTH_ENABLED` 键 | `json_get` 返回空串 |
| `render-env-from-secrets.sh:98` | 空串 → `false` |
| `config.js:206` | `'false' === 'true'` → `false` |
| **结果** | **登录墙静默关闭，服务照常启动、webhook 照常工作、页面照常打开** |

触发条件**不需要有人主动修改该值**，以下任一即可：Secrets 的 JSON 被整体替换/重建时漏了该键、
键名拼错、`APP_SETTINGS_SECRET` 指向新建的 secret、或部署机上 `jq` 不可用
（`json_get` 的 `2>/dev/null` 会吞掉错误并返回空串）。

旁证：同一段代码里 `SESSION_IDLE_TIMEOUT_MINS` 的兜底默认值是 `30`，而实际 `.env` 中为 `10`，
说明该 JSON 的各键确实是逐个显式配置的——也就确实存在"某个键未被配上"这一情形。

**处置记录（2026-08-19）**

| 项 | 决定 | 理由 |
|----|------|------|
| 默认值反转（`=== 'true'` → `!== 'false'`） | ❌ **不实施** | 经与项目所有人评估：当前生产 `.env` 已正确设为 `true`，翻转默认值会使任何"未显式声明该变量"的环境（本地开发、CI）下次部署启动失败，且 `app_users` 表**无默认账号或引导逻辑**（`docker/init_app_auth.sql`），若某环境有 `DATABASE_URL` 但从未运行 `scripts/create-admin-user.js`，翻转后会出现"登录墙生效但无账号可登"的静默锁死（webhook 免登录仍工作，故不会立即暴露）。风险经知悉后接受 |
| 启动告警 | ✅ **已实施** | `src/index.js` 在 `config.auth.enabled === false` 时打印醒目多行告警，列出被开放的高危端点，并指向 Secrets 的 `APP_SETTINGS.AUTH_ENABLED` 与 `jq` 可用性两个排查方向 |
| `/health` 暴露 `authEnabled` | ✅ **已实施** | 供监控主动探测，无需人工翻启动日志。经评估不构成额外信息泄露——登录墙一旦关闭，任意 `/api/*` 端点的响应即可暴露同一事实 |

**残余风险**：默认值仍为 fail-open。上述两项只提供**检测**能力，不提供**防护**——
即"漏配后仍会裸奔，但不再无声无息"。若后续新增部署环境，建议在
`scripts/render-env-from-secrets.sh` 中改为"该键缺失即 `exit 1`"，
或在 Secrets 的 `APP_SETTINGS` 模板中固化该键，从源头消除缺省路径。

**验证**（2026-08-19）：

```
AUTH_ENABLED=false → 启动日志输出 🚨 告警块；/health.config.authEnabled = false
AUTH_ENABLED=true  → 无告警；/health.config.authEnabled = true；
                     未登录 GET /api/audit-log → 401；GET /api/tr/credentials → 401
```

---

### 🟡 C-05 登录接口无暴力破解防护

| 项目 | 内容 |
|------|------|
| **位置** | `src/routes/auth-routes.js` |
| **严重度** | 🟡 中 |

`POST /auth/login` 无速率限制、无失败计数、无账号锁定、无验证码。密码本身用 bcryptjs
正确哈希存储（`user-persistence-service.js:48`，未发现明文留存），故风险限于在线爆破。
考虑到该系统可解冻资金并持有两家托管/合规平台的 API 凭证，建议接入
`express-rate-limit`（对 `/auth/login` 限流）+ 连续失败 N 次锁定账号。

---

### 🟡 C-06 会话 Cookie 的 `secure` 属性与反代配置耦合

| 项目 | 内容 |
|------|------|
| **位置** | `src/config.js:221-222` |
| **严重度** | 🟡 中 |

```js
behindReverseProxy: process.env.BEHIND_REVERSE_PROXY === 'true',
cookieSecure:       process.env.BEHIND_REVERSE_PROXY === 'true',
```

`cookieSecure` 复用了 `BEHIND_REVERSE_PROXY` 的值。语义上二者不等价：一个 HTTPS 直连
（未经反代）的部署会得到 `secure: false` 的会话 Cookie，可能经明文信道传输。
建议拆成独立的 `SESSION_COOKIE_SECURE`，默认从严。

---

## 2. 开发层面发现

### 🟠 D-01 审计日志脱敏遗漏 `appToken`（已修复）

| 项目 | 内容 |
|------|------|
| **位置** | `src/services/audit-log-service.js:23-26` |
| **严重度** | 🟠 高 |
| **状态** | ✅ 2026-08-19 已修复 |

`SENSITIVE_KEYS` 集合包含 `secretkey` / `webhooksecret` / `apikey`，但**不含 `apptoken`**。
而 `POST|PATCH /api/tr/credentials` 的请求体字段名正是 `appToken`
（`sumsub-credential-service.js:116,152`），导致 Sumsub App Token 以**明文**写入
`app_audit_log.request_body` 列。

内部不一致是判断这是缺陷而非有意为之的依据：同一字段在 API **返回值**中是经
`credential-crypto.js` 的 `mask()` 掩码处理的（`sumsub-credential-service.js:74`）——
系统已经认定该字段敏感，只是审计日志这一侧漏了。

**修复**：补入 `apptoken`、`apitoken`、`sessionsecret`、`credentialencryptionkey` 四个键。

**验证**：
```json
输入 {"clientId":"acme","appToken":"sbx:abc123","secretKey":"s3cr3t","apiUrl":"...","nested":{"webhookSecret":"w","label":"keep"}}
输出 {"clientId":"acme","appToken":"***","secretKey":"***","apiUrl":"...","nested":{"webhookSecret":"***","label":"keep"}}
```
`clientId` / `apiUrl` / `label` 等审计所需的非敏感字段正确保留。

**遗留建议**：当前脱敏是**黑名单**机制，新增敏感字段时容易再次遗漏（本次即为一例）。
对 `/api/tr/credentials`、`/api/fireblocks/workspaces` 这类纯凭证端点，
建议改为白名单（只记录 `clientId`/`env`/`label` 等已知安全字段），或整体不记录 `request_body`。

---

### 🟠 D-02 依赖存在 1 项高危漏洞（nodemailer）

| 项目 | 内容 |
|------|------|
| **当前版本** | nodemailer 6.10.1（`package.json` 声明 `^6.9.0`） |
| **严重度** | 🟠 高 |
| **状态** | 待决策（修复需跨主版本） |

`npm audit --production` 结果：

| 严重度 | 包 | 问题 | 修复 |
|--------|------|------|------|
| **HIGH** | nodemailer | Email to an unintended domain can occur due to Interpretation Conflict | → 9.0.5（**跨主版本**） |
| MODERATE | @azure/msal-node | 传递依赖 uuid | → 5.6.0（跨主版本） |
| MODERATE | uuid | v3/v5/v6 缺少 buffer 边界检查 | 同上 |
| LOW | body-parser | 无效 limit 值导致大小限制静默失效 | 可直接修 |

nodemailer 这条与本系统关联度很高：**邮件可能被投递到非预期域名**，而本系统通过邮件发送
Sumsub WebSDK 确认链接（含 TR 场景下的客户身份信息）。若地址解析产生歧义，
存在把含 PII 的合规确认链接发往错误域名的风险。

**建议**：单独排期评估升级 nodemailer 至 9.x。`modules/src/notification/notification.service.js`
仅使用 `createTransport()` + `sendMail()` 两个稳定 API，升级面预计可控，但需回归
Mailtrap / Mailgun SMTP / Graph 三条投递路径。`npm audit fix`（不带 `--force`）可直接修复
body-parser 一项。

---

### 🟡 D-03 `freeze-store` 内存 Map 与持久化影子表的双写一致性

| 项目 | 内容 |
|------|------|
| **位置** | `src/services/fireblocks-transaction-service.js:466-476`、`freeze-coordinator-service.js:35-43` |
| **严重度** | 🟡 中（设计取舍，非缺陷） |

冻结状态同时存在于内存 `Map`（`freeze-store.js`，权威）与 `travel_rule_inbound_freezes` 表
（影子，供重启后 rehydrate）。对影子表的写入一律是 **best-effort 且不 await**：

```js
inboundFreezePersist.register({ ... });   // 不 await，失败仅 console.warn
```

这个取舍本身有充分理由并已写在注释里（数据库故障不应否定"冻结实际已成功"这一事实）。
但推论是：**数据库写入失败 + 进程重启**的组合会导致该冻结记录彻底从系统视野消失——
资金仍在 Fireblocks 侧冻结，但本系统不再知道它的存在，后续 Sumsub 审核通过的 webhook
将找不到对应记录，交易永久滞留冻结状态，需人工介入。

现有 `POST /api/fireblocks/freeze/register` 手动补登记接口是该场景的缓解手段。
**建议**：为影子表写入失败增加显式告警通道（而非仅 `console.warn`），
并在监控面板暴露"内存 Map 条目数 vs 影子表活跃条目数"的一致性指标。

---

### 🟡 D-04 `redact()` 对超大请求体无长度限制

| 项目 | 内容 |
|------|------|
| **位置** | `src/services/audit-log-service.js:42-54` |
| **严重度** | 🟡 中 |

`request_body` 整体 `JSON.stringify` 后入库，无截断。`POST /api/wallet/import` 单批支持
**10,000 条**钱包地址（PRD F-14），此类请求会在 `app_audit_log` 中产生极大的行。
建议截断至固定长度（如 8 KB）并标注 `"__truncated": true`。

---

## 3. 文档漂移

以下为审查中发现的 PRD 与代码实际状态不符之处，**已在本轮同步至 PRD v2.5**（中英双语）。
单独列出是因为其中两项会**直接误导合规判断**。

| # | 漂移内容 | 影响 |
|---|---------|------|
| 1 | **PRD §9 仍将 `freeze-store` / `tr-hash-sync-store` / `counterparty-capture-store` 列为「纯内存 Map，生产上线前必须改造为落盘存储」** | ⚠️ **误导**：这三者早已完成持久化（`travel_rule_inbound_freezes`、`travel_rule_hash_sync_pending`、`travel_rule_counterparty_capture_pending` 三表 + `src/index.js:192` 的 `rehydrateFreezeStore()`）。按旧文档判断会得出"系统尚不可上线"的错误结论 |
| 2 | **PRD §2.2 场景 B 的入金步骤顺序错误**（记为「步骤2 提交 TR → 步骤3 冻结」） | ⚠️ **误导**：2026-08-18 的竞态修复已将冻结提前至 TR 提交**之前**（`fireblocks-transaction-service.js:421-481`）。原顺序存在真实竞态——Sumsub 秒批的 webhook 可能先于冻结完成到达，导致交易永久卡死。旧文档描述的正是那个已知有缺陷的旧流程 |
| 3 | 数据模型仅记录 8 张表，实际 **28 张**（32 个迁移文件） | 数据资产盘点不完整，影响数据留存/删除策略制定 |
| 4 | 完全未记录的功能：Incoming Transfer Request 预检、同一客户内部转账跳过 TR、入金强制 `company` 类型、Level 运行时配置、Sumsub 多租户凭证、Workspace 凭证加密入库、邮件模式运行时开关、登录/审计日志、TR 完成通知邮件、Vault/白名单 `asset.added` 监测 | 约 10 项能力（含多项合规相关）不在文档覆盖范围内 |
| 5 | API 一览记录约 40 个端点，实际约 **90 个**；`openapi.yaml` 停留在 2026-07-19 | `/api/company-clients`、`/api/counterparties`、`/api/mail-settings`、`/api/level-settings`、`/api/audit-log`、`/auth/*` 六组端点完全缺失 |
| 6 | §8.2 Level 配置仍记为环境变量（`KYC_LEVEL_INDIVIDUAL` 等）；§8.3 邮件配置仅列 `MAILTRAP_*` | Level 已改为数据库运行时配置（`app_level_settings`）；邮件新增 `REAL_SMTP_*` / `GRAPH_*` 两套投递方式 |

> `openapi.yaml` / `openapi.en.yaml` / `INTEGRATION_GUIDE*.md` / `SCENARIOS.md` 本轮**未更新**
> （按约定范围仅同步 PRD 中英双语），漂移依然存在，建议单独排期。

---

## 4. 已确认正确的控制项

审查中逐项核对、确认实现正确的部分，一并记录以便后续复审对比：

- ✅ **凭证静态加密**：`sumsub_credentials.secret_key_enc`、`fireblocks_workspaces.secret_key_pem_enc`
  均为 AES-256-GCM（`credential-crypto.js`），密钥未配置时**抛错而非明文兜底**，取舍正确
- ✅ **密码存储**：bcryptjs 单向哈希，明文不落库不入日志（`user-persistence-service.js`）
- ✅ **Fireblocks 签名算法**：RSA-SHA512 实现正确（问题在触发条件，见 C-02，不在算法）
- ✅ **Webhook 幂等**：`fireblocks_webhook_events` 表以 `INSERT ... ON CONFLICT DO NOTHING`
  原子认领，同时防住顺序重投与并发重投（`fireblocks-routes.js:199-206`）
- ✅ **冻结竞态修复**：2026-08-18 将冻结提前至 TR 提交前，并以 `fb:` 前缀 key 作为最可靠匹配路径，
  从根本上消除了"Sumsub 秒批 webhook 早于冻结 API 完成"的时间窗口
- ✅ **多租户凭证隔离**：webhook 按 `(clientId, sandboxMode→env)` 精确匹配单条凭证，
  已废弃早期"逐个试 webhookSecret 猜环境"的模糊做法
- ✅ **审计日志不阻塞主流程**：`res.on('finish')` 异步写入，失败仅告警（fail-open 约定一致）
- ✅ **分支1 风险边界**：通用分支1 仅采信 `source='sumsub_verified'` 的档案，
  明确拒绝回退到人工维护的地址簿数据（`fireblocks-transaction-service.js:673-696`），
  与 F-18 的人工地址簿保持隔离——该边界有清晰注释说明，是有意识的风险决策

---

## 5. 建议处置优先级

| 优先级 | 项目 | 建议时间 |
|--------|------|---------|
| ~~P0~~ | ~~C-01 Sumsub 签名 fail-open~~ | ✅ 已修复 |
| ~~P1~~ | ~~D-01 appToken 脱敏~~ | ✅ 已修复 |
| ~~P1~~ | ~~C-03 测试端点生产禁用~~ | ✅ 已处置：两个端点连同 CLI 整体删除 |
| ~~P1~~ | ~~C-04 `AUTH_ENABLED` 默认值反转~~ | ⚠️ 风险已知悉并接受；已加检测（告警 + `/health`），默认值不变更 |
| **P3** | C-04 残余：`render-env-from-secrets.sh` 缺键即 `exit 1`，或在 Secrets 模板固化该键 | 新增部署环境前建议处理 |
| ~~P2~~ | ~~C-02 Fireblocks 签名判定默认从严~~ | ✅ 已修复：判据反转 + 观测日志 |
| **P2** | D-02 nodemailer 升级至 9.x | 单独排期，需回归三条投递路径 |
| **P3** | C-05 登录限流 / C-06 Cookie secure 解耦 | 迭代中处理 |
| **P3** | D-01 遗留项：凭证端点改白名单脱敏 | 迭代中处理 |
| **P3** | D-03 影子表一致性告警 / D-04 请求体截断 | 迭代中处理 |
| **P3** | openapi / INTEGRATION_GUIDE / SCENARIOS 文档同步 | 单独排期 |

---

## 附录：本轮代码改动

| 文件 | 改动 |
|------|------|
| `src/webhooks/sumsub-signature.js` | 缺签名头由 fail-open 改为判定失败；`===` 比较改为 `crypto.timingSafeEqual()` |
| `src/routes/tr-routes.js` | `if (uniqueSecrets.length && sig)` → `if (uniqueSecrets.length)`，`!sig` 显式 403；补未配置 secret 时的告警分支 |
| `src/services/audit-log-service.js` | `SENSITIVE_KEYS` 补入 `apptoken`/`apitoken`/`sessionsecret`/`credentialencryptionkey` |
| `src/routes/fireblocks-routes.js` | C-02：签名判据由「是 production 才严格」反转为「仅明确解析出 active sandbox 凭证才宽松」；新增签名校验观测日志 |
| `src/index.js` | 登录墙关闭时打印多行醒目告警（C-04 检测措施，**不改变默认值/任何行为**）；`/health` 的 `config` 增加 `authEnabled` 字段供监控探测 |
| `docs/PRD.md` / `docs/PRD_EN.md` | 同步至 v2.5（见 §3 文档漂移） |

三个文件均通过 `node --check` 语法校验，签名校验与脱敏逻辑各 6 项 / 1 项断言测试通过。

---

*报告结束 — 本报告由代码静态审查得出，未执行渗透测试或运行时验证。
C-01 的攻击路径经逻辑推演确认，建议在预发布环境实测复现以验证修复有效性。*
