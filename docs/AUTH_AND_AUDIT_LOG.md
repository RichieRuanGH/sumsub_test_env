# 登录认证 + 手动操作审计日志

**版本**：v1
**受众**：负责部署/运维这套系统的工程师
**最后更新**：2026-08-11

---

## 目录

- [登录认证 + 手动操作审计日志](#登录认证--手动操作审计日志)
  - [目录](#目录)
  - [1. 背景与目标](#1-背景与目标)
  - [2. 设计概览](#2-设计概览)
  - [3. 涉及文件](#3-涉及文件)
  - [4. 环境变量](#4-环境变量)
  - [5. 启用步骤](#5-启用步骤)
  - [6. 账号管理](#6-账号管理)
  - [7. 审计日志](#7-审计日志)
  - [8. 安全说明](#8-安全说明)
  - [9. 已知限制（v1 范围之外）](#9-已知限制v1-范围之外)
  - [10. 排查](#10-排查)

---

## 1. 背景与目标

项目部署在公司服务器上供内部员工使用。系统里的手动操作涉及不少敏感内容——录入 Fireblocks 私钥、操作出入金冻结、切换合规凭证等——之前任何知道 URL 的人都能直接访问，没有身份识别，也没有操作记录。这套改动加了两层能力：

- **登录网关**：未登录不能访问任何管理页面或 `/api/*` 接口（两个外部 webhook 端点除外）。
- **手动操作审计日志**：记录"谁在什么时候调用了哪个接口"，供事后排查。

**不影响现有业务逻辑**是硬性约束：认证和审计都做成请求级中间件，插在中间件链的最前面，没有改动任何一个现有路由文件的业务代码。默认关闭（`AUTH_ENABLED=false`），需要显式开启。

## 2. 设计概览

| 用途 | 选型 | 备注 |
|---|---|---|
| 密码哈希 | `bcryptjs` | 纯 JS 实现，避免 `node:18-alpine` 镜像里没有编译工具链导致原生 `bcrypt` 装不上 |
| 登录态 | `express-session`（服务端 session，非 JWT） | 登出即 `session.destroy()`，立即生效，不需要 refresh token |
| Session 存储 | Postgres（`connect-pg-simple`） | 复用项目已有的 `DATABASE_URL`，不引入 Redis（虽然 Redis 容器已经起了，但项目代码目前完全没接它） |
| 闲置超时 | `express-session` 的 `rolling: true` + `maxAge` | 每次请求刷新倒计时，连续 N 分钟无请求才会话失效——不是登录后固定 N 分钟到期 |

**请求处理顺序**（`src/index.js`）：body 解析 → （`AUTH_ENABLED=true` 时）`session` → `requireAuth` → `auditLog` → `express.static('public')` → 各业务路由。

- `requireAuth`：按路径白名单放行（健康检查、登录页、登录/登出/当前用户接口、两个 webhook），其余请求检查 `req.session.user`；API 路径未登录返回 `401`，页面路径重定向到 `/login.html`。`AUTH_ENABLED=false` 时直接放行所有请求。
- `auditLog`：只记录 `/api/*` 下的 `POST/PUT/PATCH/DELETE` 请求，显式排除两个 webhook（它们已有自己的事件日志表）。请求体落库前会脱敏（见 [第 7 节](#7-审计日志)）。这个中间件**不受 `AUTH_ENABLED` 开关影响**，未登录场景下 `user_id`/`username` 记 `null`。

## 3. 涉及文件

```
docker/init_app_auth.sql                    # 新增表：app_users / session / app_audit_log
src/config.js                                # 新增 config.auth 配置块
src/index.js                                 # 接入 session 中间件 + requireAuth + auditLog + /auth 路由
src/middleware/auth-middleware.js            # requireAuth() / auditLog()
src/routes/auth-routes.js                    # POST /auth/login、/auth/logout、GET /auth/me
src/routes/audit-log-routes.js               # GET /api/audit-log（操作日志查询）
src/services/user-persistence-service.js     # app_users 表的增删改查 + bcrypt 密码校验
src/services/audit-log-service.js            # app_audit_log 的写入 + 脱敏 + 查询
public/login.html                            # 登录页（纯内联 CSS/JS，不拆分静态资源）
public/travel-rule.html + js/travel-rule.js  # 「📜 操作日志」查看页（p-auditlog 面板 + loadAuditLog()）
scripts/create-admin-user.js                 # CLI：创建账号（v1 无自助注册、无管理页面）
scripts/change-password.js                   # CLI：修改已有账号的密码
```

## 4. 环境变量

在 `.env` 里配置，`docker-compose.yml` 的 `app.environment` 显式白名单也已经加了这几个变量的转发（这个项目里 `.env` 的变量不会自动进容器，只有列在 `environment:` 里的才会）。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `AUTH_ENABLED` | `false` | 登录墙总开关。`false` 时代码全部部署但不生效，现有页面/接口行为不变 |
| `SESSION_SECRET` | 无，必填 | session cookie 签名密钥。**每个环境都应该用 `openssl rand -hex 32` 重新生成一个，不要跨环境复用** |
| `SESSION_IDLE_TIMEOUT_MINS` | `5` | 闲置多少分钟自动登出（滚动刷新，不是固定到期时间） |
| `BEHIND_REVERSE_PROXY` | `false` | 是否部署在 HTTPS 反向代理（nginx/Caddy 等）之后——同时控制 `trust proxy` 和 cookie 的 `secure` 标志，见 [第 8 节](#8-安全说明) |

`AUTH_ENABLED=true` 但 `SESSION_SECRET` 未配置时，`express-session` 会在服务启动时直接抛错——这是有意的"启动失败"而不是"静默用不安全的默认密钥"。

## 5. 启用步骤

```bash
# 1. 在 .env 里生成一个真实的 session 密钥（不要用文档里的示例值）
openssl rand -hex 32

# 2. 编辑 .env
AUTH_ENABLED=true
SESSION_SECRET=<上一步生成的值>

# 3. 重启 app 容器（数据库迁移 docker/init_app_auth.sql 如果是第一次启用，
#    需要先手动跑一遍——docker-entrypoint-initdb.d 只在 postgres 数据卷第一次初始化时执行，
#    已经在跑的数据库不会自动应用新迁移文件）
docker exec -i sumsub-postgres psql -U sumsub_user -d sumsub_testdb < docker/init_app_auth.sql
docker compose up -d app
```

开启后访问任意页面会被重定向到 `/login.html`；调 `/api/*` 接口未登录会收到 `401`。

## 6. 账号管理

v1 没有自助注册、也没有账号管理页面——加账号统一用 CLI 脚本：

```bash
docker exec -it sumsub-app node scripts/create-admin-user.js <用户名> <密码> [显示名]
```

- 密码要求至少 8 位（脚本内校验），存储时用 `bcryptjs` 单向哈希，明文密码不落库、不出现在任何日志里。
- 用户名已存在会报错，不会静默覆盖。
- 目前没有"改密码"的接口/页面，改密码用另一个 CLI 脚本：

  ```bash
  docker exec -it sumsub-app node scripts/change-password.js <用户名> <新密码>
  ```

  内部就是按用户名查到账号后调用 `user-persistence-service.js` 的 `changePassword(id, newPassword)`。改密码不会影响该账号当前已登录的 session（session 里只存了 `id`/`username`/`displayName`，不存密码本身）——如果需要强制其它设备立即重新登录，得另外去清空 `session` 表里对应的行，这个脚本不做这件事。
- `app_users` 表有 `status` 列（`active`/`disabled`），禁用账号不需要删记录，改这一列即可（`setStatus()`）。

## 7. 审计日志

`app_audit_log` 表记录所有 `/api/*` 的增删改请求（GET 查询不记录，避免被列表页的高频查询灌爆）：

| 列 | 说明 |
|---|---|
| `user_id` / `username` | 操作人；未登录场景（`AUTH_ENABLED=false`）为 `NULL` |
| `method` / `path` | HTTP 方法 + 请求路径 |
| `status_code` / `duration_ms` | 响应状态码 + 耗时 |
| `request_body` | 请求体（JSONB），已脱敏 |
| `ip` / `created_at` | 来源 IP + 时间 |

**脱敏**：`audit-log-service.js` 的 `redact()` 会递归把 `password`/`secretKey`/`secretKeyPem`/`privateKey`/`apiKey`/`clientSecret`/`webhookSecret`/`token` 等已知敏感字段（大小写不敏感）替换成 `"***"` 再落库——这个系统的手动接口里本来就有录入 Fireblocks 私钥、Sumsub 凭证这类场景，审计日志不能把这些原文存成明文。

登录/登出本身不在 `/api/*` 下，不会被这个通用中间件记录，但 `auth-routes.js` 里单独调用了一次 `audit-log-service.record()`，所以登录/登出事件同样能在 `app_audit_log` 里查到（`path` 是 `/auth/login`/`/auth/logout`）。

**查看方式**：Travel Rule 页面顶部导航「📜 操作日志」——列表支持按路径关键字筛选 + 条数切换（50/100/300），数据来自 `GET /api/audit-log?limit=&path=`（`src/routes/audit-log-routes.js`）。这个接口跟其它 `/api/*` 一样受 `requireAuth` 保护，未登录访问会 401；它本身是 GET 请求，不会被 `auditLog` 中间件记录（只记 POST/PUT/PATCH/DELETE），查看日志这个动作不会把自己也变成一条日志。

也可以直接查库：

```sql
SELECT * FROM app_audit_log ORDER BY id DESC LIMIT 50;
```

## 8. 安全说明

- **登出立即失效，不做宽限期**：`POST /auth/logout` 走 `session.destroy()`，同一个 cookie 之后再请求会被当成未登录处理。
- **闲置超时**：默认 5 分钟无请求自动登出（`SESSION_IDLE_TIMEOUT_MINS`），每次请求都会刷新这个倒计时。
- **反向代理**：如果公司服务器把这个服务放在 HTTPS 反向代理后面，需要把 `BEHIND_REVERSE_PROXY` 设成 `true`——这会同时打开 Express 的 `trust proxy` 和 session cookie 的 `secure` 标志。没设对的话，secure cookie 在代理转发的场景下可能写不进浏览器，导致登录后立刻又被要求登录。如果服务器直接裸跑 HTTP，保持 `false`。
- **数据库不可用时的行为是拒绝服务，不是静默放行**：这是项目里唯一一处不跟随"数据库不可用就优雅降级"惯例的地方——`AUTH_ENABLED=true` 但数据库连不上时，登录/session 校验会直接报错，而不是让登录墙形同虚设。
- **两个 webhook 端点完全不经过这套认证/审计逻辑**：它们用 Sumsub/Fireblocks 各自的签名校验机制，不是浏览器 session，路径写死在白名单里。

## 9. 已知限制（v1 范围之外）

- 没有账号管理页面（增删账号、改密码）——目前都是 CLI 脚本，账号管理不像审计日志那样有前端页面。
- 没有角色/权限区分——`app_users` 表结构预留了扩展空间，但 v1 只有"登录了就能用、没登录就不能用"这一层。
- `index_codex.js` 不在改动范围内——`package.json` 的实际入口是 `src/index.js`，前者是未被引用的旧文件。

## 10. 排查

| 现象 | 可能原因 |
|---|---|
| `AUTH_ENABLED=true` 但访问任何页面都 500 | `SESSION_SECRET` 未配置，或数据库连不上（`DATABASE_URL` 未设置/`docker/init_app_auth.sql` 还没跑过） |
| 登录成功后马上又要求登录 | 大概率是反向代理场景下 `BEHIND_REVERSE_PROXY` 没设对，secure cookie 没能正确写入 |
| 改了 `.env` 不生效 | 忘了重启 `app` 容器（`docker compose up -d app`）；`docker-compose.yml` 的 `app.environment` 白名单里如果漏加了新变量，容器里也读不到 |
| 审计日志表里查不到某次操作 | 确认该请求方法是否为 `POST/PUT/PATCH/DELETE`（GET 不记录），路径是否在 `/api/*` 下 |
