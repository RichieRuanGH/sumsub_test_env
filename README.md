# Fireblocks × Sumsub Travel Rule 合规集成平台

面向内部开发团队的项目说明。本文档只覆盖「怎么把项目跑起来、怎么用」——完整的架构/模块说明、业务需求、外部系统对接的序列流程分别在 [docs/](docs/) 目录下的专门文档中。

**English version**: [README_EN.md](README_EN.md)

---

## 这是什么

一个 Node.js/Express 后端，把 **Fireblocks**（数字资产托管/交易执行）和 **Sumsub**（KYC/KYB + Travel Rule 合规）用 Webhook 串联起来，实现：

- 出金交易自动触发 Travel Rule 合规提交（已知对方身份时全自动提交，跳过 SDK；否则引导用户完成 WebSDK 确认）
- 入金交易缺少 Travel Rule 数据时自动冻结资金，待合规确认后自动解冻
- Applicant（KYC/KYB）按个人/企业类型自动匹配审核级别，并持久化已批准记录
- 出金交易链上确认后自动把交易哈希回传给 Sumsub
- Sumsub 钱包地址白名单导入与关联

技术栈：Node.js 20 + Express 4，PostgreSQL（可选，未配置时自动降级）、Redis（预留）、Docker Compose、ngrok（本地开发内网穿透）。

## 项目里有什么文档

| 文档 | 内容 |
|------|------|
| **本 README** | 快速上手：配置、启动、常用命令 |
| [docs/INTEGRATION_GUIDE.md](docs/INTEGRATION_GUIDE.md) | 完整技术手册：每个 `src/` 文件的职责、依赖关系图、独立调用业务逻辑的方法、全部 API 用法、Webhook 集成、测试调试、上线 Checklist |
| [docs/PRD.md](docs/PRD.md) | 产品需求文档：业务背景、使用场景、功能需求列表（F-01 ~ F-15）、数据模型、风险与约束 |
| [docs/SCENARIOS.md](docs/SCENARIOS.md)（英文） | 面向**外部系统对接**的场景化时序图：鉴权、白名单地址添加、出金/入金 Travel Rule 的完整调用序列 |

英文版对应文档：[INTEGRATION_GUIDE_EN.md](docs/INTEGRATION_GUIDE_EN.md)、[PRD_EN.md](docs/PRD_EN.md)。

> `react-app/` 是一个独立的 Vite 项目，不在本 README 及上述文档范围内。

---

## 快速开始

### 1. 前置条件

- Docker & Docker Compose（推荐用 Docker Desktop）
- 或本地 Node.js 20+（不用 Docker 跑的话）
- Sumsub 账号（Sandbox App Token + Secret Key）
- Fireblocks 账号（API Key + RSA 私钥）—— 冻结/解冻功能必需
- 一个 SMTP 账号（本地开发推荐 [Mailtrap](https://mailtrap.io) 沙盒，免费）

### 2. 配置 `.env`

项目根目录需要一个 `.env` 文件（已在 `.gitignore` 中排除，不会被提交）。核心必填项：

```bash
# Sumsub Sandbox 凭证
SUMSUB_APP_TOKEN=sbx:your_app_token
SUMSUB_SECRET_KEY=your_secret_key

# 应用公网地址（本地用 ngrok 自动生成的地址，生产用真实域名）
APP_BASE_URL=https://your-ngrok-domain.ngrok-free.dev

# Sumsub Webhook 验证密钥（在 Sumsub 控制台 Webhooks 页面设置后填这里）
WEBHOOK_SECRET=your_webhook_secret

# 邮件（Mailtrap 沙盒示例）
MAILTRAP_HOST=sandbox.smtp.mailtrap.io
MAILTRAP_PORT=2525
MAILTRAP_USER=your_mailtrap_user
MAILTRAP_PASS=your_mailtrap_pass
DEFAULT_NOTIFY_EMAIL=your_email@example.com

# Fireblocks（钱包地址查询 + 冻结/解冻交易必需）
FIREBLOCKS_API_KEY=your_fireblocks_api_key
# 默认凭证连的是主网时才需要（缺省 testnet），见 docs/ASSET_CODE_MAPPING.md
# FIREBLOCKS_NETWORK_TYPE=mainnet
```

完整变量表（含可选项、生产环境变量、KYC Level 配置等）见 [INTEGRATION_GUIDE.md §2](docs/INTEGRATION_GUIDE.md#2-环境变量配置)。

Fireblocks 的 RSA 私钥文件需要放到：

```
auth/fireblocks_secret.key
```

（从 Fireblocks Console → Settings → API Keys 下载后重命名放入，Docker 已通过 volume 挂载此目录。）

### 3. 用 Docker Compose 启动（推荐）

```bash
# 启动全部服务（app + postgres + redis + ngrok）
docker compose up -d

# 看日志
docker compose logs -f app

# 验证启动成功
curl http://localhost:3000/health
```

### 4. 或者本地直接跑（不用 Docker）

```bash
npm install
npm run dev      # nodemon 热重载
# 或
npm start        # 生产模式
```

### 5. 拿到 ngrok 公网地址

```bash
open http://localhost:4040          # ngrok 管理界面
# 或
curl http://localhost:3000/api/ngrok-url
```

把拿到的地址填回 `.env` 的 `APP_BASE_URL`，并同步配置到 Sumsub 控制台和 Fireblocks 控制台的 Webhook URL 里（见 [INTEGRATION_GUIDE.md §7](docs/INTEGRATION_GUIDE.md)）。

> **改完代码要重启**：`docker compose restart app` 才生效（Node `require()` 在进程启动时缓存模块，只有本地 `npm run dev` 的 nodemon 模式会热更新）。`public/` 是静态资源目录，改前端文件不用重启容器。

---

## 常用命令

```bash
# Lint / 单元测试
npm run lint
npm test

# 数据库迁移
npm run db:migrate
```

> **`npm run test:mock` 已于 2026-08-19 移除**（连同 `POST /api/fireblocks/test/outbound`、
> `/test/inbound` 两个端点）。它们名为"模拟测试"，实际调用的是与真实 webhook 完全相同的处理链路，
> 且交易 ID、收件邮箱等字段全部由调用方指定——可以冻结任意一笔真实交易、向任意地址发送含
> WebSDK 链接的邮件、在生产 Sumsub 账号写入合规记录。详见 `docs/COMPLIANCE_REVIEW.md` C-03。
>
> 现在要在不依赖真实 Fireblocks 交易的情况下验证流程，请改用：
> - 从 Fireblocks 侧重发 webhook（保留完整签名校验，最贴近真实）
> - `POST /api/tr/direct-submit`（手动出金直接提交）
> - `POST /api/tr/txns/inbound`（手动入金检查 Step B）

本地还有几个可视化调试页面（Express 静态托管，无需构建）：

| 页面 | 用途 |
|------|------|
| `/` (index.html) | 主控制台，健康检查 |
| `/travel-rule.html` | 出金/入金 Travel Rule + KYC 全流程手动测试页面 |
| `/api-tester.html` | 所有后端 API 的可视化调用工具 |
| `/test-cases.html` | 预置的集成测试用例 |

---

## 项目结构一览

```
src/
├── index.js          # 应用入口
├── config.js         # 配置中心（所有环境变量在此统一解析）
├── routes/           # HTTP 层（tr-routes.js / fireblocks-routes.js / wallet-routes.js）
├── services/         # 业务逻辑层（不依赖 Express，可被独立复用）
└── webhooks/         # Webhook 签名验证（Sumsub HMAC / Fireblocks RSA）
public/                # 静态前端（原生 HTML/JS，无构建步骤）
scripts/               # CLI 测试脚本
docker/                # PostgreSQL 初始化 SQL
docs/                  # 详细文档（见上方文档表）
```

每个 `src/` 文件的具体职责、依赖关系图、以及如何在不启动 Express 的情况下直接复用这些业务逻辑模块，见 [INTEGRATION_GUIDE.md §3 核心模块说明](docs/INTEGRATION_GUIDE.md) 和 [§4 后台业务逻辑独立调用指南](docs/INTEGRATION_GUIDE.md)。

---

## 遇到问题怎么办

先看 [INTEGRATION_GUIDE.md §8 测试与调试](docs/INTEGRATION_GUIDE.md) 里的常见问题排查表（签名不匹配、冻结未生效、Webhook 没收到、Sandbox Mock 证件覆盖真实信息等），基本都能对上号。仍解决不了的，找项目负责人或在团队群里问。
