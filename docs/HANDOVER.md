# 交接说明 / Handover Note

最后更新 2026-12-12。这是项目原维护人离开公司前的最后一次保存提交，记录"哪些东西在 Git 里、哪些不在"，方便接手人继续。

## 1. 仓库里有什么

- 全部源码、前端页面、测试（`npm test`，7 个套件 / 129 个用例，提交时全部通过）、Docker 编排与数据库迁移脚本。
- 文档见 `docs/`：`PLATFORM_SPEC*.html`（平台说明）、`operations-sop.html`（操作手册，截图在 `docs/sop-images/`）、`DATABASE_MIGRATIONS.md`（升级已有数据库的方式）、`INTEGRATION_GUIDE*.md`、`openapi*.yaml/html`。
- 项目总体介绍见 `README.md` / `README_EN.md`。

## 2. 不在 Git 里、必须另行交接的东西

这些被 `.gitignore` 排除，只存在于原维护人的本机，接手前需要通过公司认可的渠道拿到（或重新生成）：

| 内容 | 位置 | 丢失后果 |
| --- | --- | --- |
| `.env`（Sumsub 沙盒/生产凭证、Webhook 密钥、邮件、Fireblocks API Key 等） | 项目根目录 | 服务无法连接外部系统，需重新申请/配置 |
| `CREDENTIAL_ENCRYPTION_KEY`（在 `.env` 内） | 同上 | **库里 `sumsub_credentials` 和 `fireblocks_workspaces` 的密文无法解密**，等于丢失所有已存凭证 |
| `auth/fireblocks_secret.key` | `auth/` | Fireblocks 默认 Workspace 无法签名请求 |
| `config/fireblocks-workspaces.json` | `config/` | 仅为旧式配置（当前内容近乎为空），多 Workspace 实际存在数据库里 |
| Docker 卷 `sumsub_test_env_postgres_data` | 本机 Docker | 见下节 |

密钥与 `.env` 不要提交到 Git，也不要通过聊天/邮件明文传递。

## 3. 数据库（Docker 卷 `sumsub_test_env_postgres_data`）

- 约 13 MB，是业务数据的唯一副本：Travel Rule 状态事件与记录、交易对手地址簿、本公司客户与金库绑定、Workspace 与 Sumsub 凭证（密文）、白名单地址、操作审计日志、登录账号等。
- Redis 当前为空，无需保存。
- 日志目录 `logs/` 为空，无需保存。
- 备份方式（卷内数据库名/用户见 `docker-compose.yml`）：
  ```bash
  docker exec sumsub-postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > sumsub_db.dump
  ```
- 恢复到新环境：先 `docker compose up -d` 起一个全新的库，再
  ```bash
  docker exec -i sumsub-postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' < sumsub_db.dump
  ```
  恢复后，要让库里的密文可用，新环境的 `.env` 必须带有**同一个** `CREDENTIAL_ENCRYPTION_KEY`。
- 备份文件含客户与交易对手数据及加密后的凭证，按公司数据规范保管，不要放进仓库。

## 4. 运行与升级提示

- 启动：`docker compose up -d`；改了代码要 `docker restart sumsub-app`（node 进程不会自动热更新）。
- 升级已有数据库卷：`bash scripts/db-migrate.sh`（在 `up -d` 之后跑，详见 `DATABASE_MIGRATIONS.md`）。`docker/init*.sql` 只在全新初始化时按字母序执行。
- `app` 与 `postgres` 无 `depends_on`：同时重启时 Workspace 缓存可能加载失败，看起来像 Workspace 丢失，重启 `sumsub-app` 即可。
- 生产部署流程见 `.gitlab-ci.yml` 与 `scripts/ec2-remote-deploy.sh`。

## 5. 远端仓库

- `origin`：GitHub（私有），分支 `fix/retire-f19-inbound-precheck` 为最新工作；`main` 在本次提交时落后，是否合并由接手人决定。
- `gitlab`：公司 GitLab，`dev` 与本分支同步到 6c7eafb，本次最后一次保存提交未推送到 GitLab。
