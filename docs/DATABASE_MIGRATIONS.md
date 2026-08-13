# 数据库结构迁移（docker/migrations + db-migrate.sh）

**版本**：v2
**受众**：负责部署/运维这套系统的工程师
**最后更新**：2026-08-13

---

## 目录

- [数据库结构迁移（docker/migrations + db-migrate.sh）](#数据库结构迁移dockermigrations--db-migratesh)
  - [目录](#目录)
  - [1. 背景与目标](#1-背景与目标)
  - [2. 设计概览](#2-设计概览)
  - [3. 涉及文件](#3-涉及文件)
  - [4. 环境变量](#4-环境变量)
  - [5. 日常使用：新增一次结构变更](#5-日常使用新增一次结构变更)
  - [6. 迁移到新环境该怎么配置](#6-迁移到新环境该怎么配置)
    - [6.1 全新空库（真正 first-time 环境）](#61-全新空库真正-first-time-环境)
    - [6.2 已有数据的库（本地开发库 / 公司环境）](#62-已有数据的库本地开发库--公司环境)
  - [7. 和 docker-entrypoint-initdb.d 的关系，以及一个已知的真实 bug](#7-和-docker-entrypoint-initdbd-的关系以及一个已知的真实-bug)
  - [8. 已知限制](#8-已知限制)
  - [9. 排查](#9-排查)

---

## 1. 背景与目标

数据库结构变更历史上靠 `docker/init_*.sql` 一堆文件 + `docker-compose.yml` 挂载到
`/docker-entrypoint-initdb.d/` 实现，这个机制只在 Postgres 数据卷为空（容器第一次建库）时生效
一次，对已有数据的库（本地开发库、公司环境）完全没用，只能靠运维手动 `psql -f` 应用，且没有任何
记录机制知道"这个脚本到底跑没跑过"。

这个问题公司 GitLab 那边已经解决过了：`.gitlab-ci.yml` 驱动的部署流水线里，每次部署到 Dev EC2
都会跑 `scripts/db-migrate.sh`，把 `docker/migrations/NNN_描述.sql` 里还没应用过的文件按顺序
执行，应用记录写进 `schema_migrations` 表（按文件名去重）。**这套方案已经在公司真实部署环境里
跑通、验证过**，本地开发环境现在采用同一套约定，不再另起炉灶。

（2026-08-13 曾经短暂在本地试过接入 `node-pg-migrate`，做出一套独立的迁移方案；发现 GitLab 那边
早就有等价的、已经在生产 CI/CD 里验证过的方案后，放弃了 node-pg-migrate，改成沿用现有方案——
详见 git 历史，这里不再展开。）

## 2. 设计概览

| 用途 | 选型 | 备注 |
|---|---|---|
| 迁移文件目录 | `docker/migrations/` | 纯 SQL，文件名 `NNN_描述.sql`（三位数字前缀 + 描述），数字决定执行顺序 |
| 执行方式 | `scripts/db-migrate.sh` | 纯 bash + `docker compose exec postgres psql`，不引入额外 npm 依赖 |
| 追踪表 | `schema_migrations`（`filename` / `applied_at`，脚本自动建） | 按**文件名**去重，不是按内容哈希——文件改名会被当成新文件重新执行，不要改已经提交过的文件名 |
| 触发时机 | GitLab CI 部署流水线里，`docker compose up -d` 之后自动跑一次 | 见 `scripts/ec2-remote-deploy.sh` 里 `/opt/app/scripts/db-migrate.sh` 那一行 |

## 3. 涉及文件

```
docker/migrations/            # 迁移文件目录，数字前缀决定顺序，目前到 026
  001_init_company_outbound.sql
  ...
  023_init_counterparty_directory_client_id.sql
  024_init_level_settings.sql                    # 2026-08-13 本地新增
  025_init_level_settings_completion_email.sql   # 2026-08-13 本地新增
  026_init_counterparty_capture_pending.sql      # 2026-08-13 本地新增
scripts/db-migrate.sh         # 迁移执行器，读 docker/migrations/，写 schema_migrations 表
docker/init_*.sql             # 原始文件依然保留——docker-entrypoint-initdb.d 首次建库仍然用它们
                               # （见第 7 节），docker/migrations/ 里的内容是从这些文件复制过去的
docker-compose.yml            # postgres 服务的 initdb.d 挂载列表（仅影响全新空库场景）
.gitlab-ci.yml                # GitLab CI：build 推 ECR → SSM 远程跑 ec2-remote-deploy.sh
scripts/ec2-remote-deploy.sh  # 在 EC2 上执行：拉镜像、渲染 .env/密钥、docker compose up -d、
                               # 跑 db-migrate.sh
scripts/render-env-from-secrets.sh   # 从 AWS Secrets Manager 渲染 .env
```

## 4. 环境变量

`scripts/db-migrate.sh` 不直接读 `DATABASE_URL`，而是通过 `docker compose exec postgres psql`
连接同一个 compose 项目里的 postgres 服务，默认参数：

```bash
PG_SERVICE=postgres        # docker-compose.yml 里 postgres 服务名
PG_USER=sumsub_user
PG_DB=sumsub_testdb
```

如果目标环境的 compose 服务名/库名/用户名不一样，用同名环境变量覆盖，例如：

```bash
PG_SERVICE=postgres PG_USER=sumsub_user PG_DB=sumsub_testdb bash scripts/db-migrate.sh
```

必须在 `docker compose` 能识别到目标项目的目录下执行（脚本内部会 `cd` 到仓库根目录，通过
`docker compose exec` 操作，不是直连数据库端口，所以不需要 `DATABASE_URL`）。

## 5. 日常使用：新增一次结构变更

1. 在 `docker/migrations/` 下新建一个文件，数字前缀取当前最大值 +1（目前最新是 `026`，下一个
   就是 `027_描述.sql`）：

   ```bash
   touch docker/migrations/027_一句话描述这次变更.sql
   ```

2. 写幂等 SQL——这不是可选的代码风格问题，是这套机制能安全重放的前提：

   ```sql
   ALTER TABLE xxx ADD COLUMN IF NOT EXISTS yyy VARCHAR(255);
   CREATE INDEX IF NOT EXISTS idx_xxx_yyy ON xxx(yyy);
   ```

3. 本地验证：

   ```bash
   npm run db:migrate     # 等价于 bash scripts/db-migrate.sh
   ```

4. 提交、推送到 `dev` 分支——GitLab CI 会在部署时自动跑这个新文件（`schema_migrations` 里没有
   这个文件名的记录，脚本会应用它并记录下来；已经跑过的文件名会被跳过，不会重复执行）。

## 6. 迁移到新环境该怎么配置

### 6.1 全新空库（真正 first-time 环境）

`docker-compose.yml` 挂载了顶层 `docker/init_*.sql` 到 `/docker-entrypoint-initdb.d/`（本地测试
用的那份，见第 7 节），空数据卷第一次起容器时会全部自动执行一遍，建出完整表结构。之后
`db-migrate.sh` 还会再跑一次——`docker/migrations/` 里的内容和 `docker/init_*.sql` 是同一份 SQL，
全部写成了幂等操作，重复执行是安全的空操作，只是把 `schema_migrations` 表正确地补全记录，不会
报错也不会重复插入数据。所以全新环境不需要额外操作，正常走 `docker compose up -d` +
`db-migrate.sh`（GitLab CI 的部署流程本来就是这个顺序）即可。

### 6.2 已有数据的库（本地开发库 / 公司环境）

已经有数据的库不能指望 `docker-entrypoint-initdb.d`（数据卷不为空不会触发），需要先确认
`schema_migrations` 表的状态：

- **如果这个库之前就是通过 GitLab CI 这条流水线部署/升级过的**（公司 Dev 环境目前就是这种）：
  `schema_migrations` 表大概率已经存在，且已经记录了当时的 `docker/migrations/` 文件。这种情况
  **不需要重新打基线**，下一次部署时 `db-migrate.sh` 会自动识别出只有新增的文件（比如这次的
  `024`/`025`/`026`）还没跑过，只应用这几个，其余全部跳过——跟日常升级流程完全一样，直接推送
  `dev` 分支即可，不需要任何额外的手工步骤。

- **如果这个库从来没跑过 `db-migrate.sh`**（比如库是很早通过旧的 `docker-entrypoint-initdb.d`
  或者手动 `psql -f` 建起来的，从没接入过这套追踪机制——本地开发库接入时就是这种情况）：
  需要手动打基线，把"已经生效"的迁移标记为已执行，不实际重跑：

  ```sql
  CREATE TABLE IF NOT EXISTS schema_migrations (
    filename   TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  INSERT INTO schema_migrations (filename, applied_at) VALUES
    ('001_init_company_outbound.sql', NOW()),
    ('002_init_counterparty_directory.sql', NOW()),
    -- ……中间省略，完整清单见 docker/migrations/ 目录本身，按文件名一一对应……
    ('026_init_counterparty_capture_pending.sql', NOW());
  ```

  执行前**务必先确认这个库上这些改动是不是真的已经生效**（比对 `docker/migrations/` 里每个文件
  对应的表/字段存不存在），不要凭猜测全部插入——插错基线记录，后面新迁移可能被错误跳过，或者
  该跳过的被重放导致报错（见第 9 节的真实案例）。确认完执行上面的 SQL，然后跑一次
  `bash scripts/db-migrate.sh`，预期输出 `applied=0 skipped=N`，就说明基线打对了。

## 7. 和 docker-entrypoint-initdb.d 的关系，以及一个已知的真实 bug

`docker-compose.yml` 里挂载 `docker/init_*.sql` 到 `/docker-entrypoint-initdb.d/` 的机制还留着，
但**只在两种路径下的行为不完全一样，这是个需要注意的真实差异**：

- **本地这份 `docker-compose.yml`**：显式给每个挂载指定了目标文件名（`02_xxx.sql`、`03_xxx.sql`
  ……），靠这个人为控制 Postgres 处理这些脚本的顺序，不依赖原始文件名的字母顺序。这次已经把
  之前发现遗漏的 6 个文件（`init_counterparty_directory_client_id.sql` 等）按正确的依赖顺序
  补进了这份挂载列表。
- **公司真实部署用的 `scripts/ec2-remote-deploy.sh`**：不是用这份 `docker-compose.yml`，而是把
  整个 `docker/` 目录原样拷到 EC2 上，直接整个挂载成 `/docker-entrypoint-initdb.d`
  （`- /opt/app/docker:/docker-entrypoint-initdb.d:ro`）。Postgres 处理这个目录时是**按原始文件名
  的字母顺序**执行的，不会理会 `docker/migrations/` 里人为设定的数字前缀顺序（`migrations/`
  子目录本身会被 Postgres 直接忽略，不受影响，只有顶层的 `docker/init_*.sql` 参与字母序执行）。

**这里有一个真实存在、目前还没修的 bug**：顶层 `docker/init_counterparty_directory_client_id.sql`
按字母顺序排在 `init_counterparty_directory_source.sql` **前面**（`client_id` < `source`），但
`client_id.sql` 的 SQL 里直接引用了 `source` 这个列——这个列是 `source.sql` 才加上去的。如果
哪天公司 Dev 环境的 EBS 卷被清空重建（灾难恢复、或者起一个全新环境），走这条真实部署路径，
`init_counterparty_directory_client_id.sql` 会因为 `source` 列还不存在而报错，整个建库过程失败。

**目前这个 bug 不会影响现在正在跑的公司环境**（那个库不是空的，`docker-entrypoint-initdb.d`
根本不会被触发），但对任何未来的"全新环境从零搭建"场景是个定时炸弹。这次先如实记录、不主动
去改 `scripts/ec2-remote-deploy.sh` / `.gitlab-ci.yml`（CI/CD 这块之前说了先不动）。修复思路很
直接：让 `ec2-remote-deploy.sh` 对全新空库也统一走 `docker/migrations/`（已经是正确的数字序）
而不是依赖顶层文件的字母序，或者干脆不再依赖 `docker-entrypoint-initdb.d` 自动建库，全新环境
也统一先建空库、再跑一次 `db-migrate.sh` 走完整套顺序。要不要现在就动手改，看你们决定。

## 8. 已知限制

- **`schema_migrations` 按文件名去重**，不校验内容哈希——如果哪个文件提交之后又被改了内容
  （而不是新建一个文件），已经应用过的环境不会重新执行，会悄悄产生环境间的 schema 漂移。
  已经提交的迁移文件视为不可变，有新需求就新建文件。
- **没有 down/回滚机制**：`db-migrate.sh` 只有正向应用，出错需要人工介入（看第 9 节）。
- **`docker/init_*.sql`（顶层）和 `docker/migrations/`（子目录）内容需要保持同步**：新增一次
  结构变更，理论上顶层原始文件也要同步维护一份（供 `docker-entrypoint-initdb.d` 全新建库使用）。
  这次 024/025/026 对应的顶层文件本来就已经存在（`docker/init_level_settings.sql` 等，早于这次
  接入迁移机制），只是把内容复制了一份到 `docker/migrations/` 里加上数字前缀，往后新增变更时
  同样需要维护"两份"。

## 9. 排查

**报错 `there is no unique or exclusion constraint matching the ON CONFLICT specification`**

本地打基线时真实踩过：如果某个库的实际历史状态比你以为的更靠后（比如后面的迁移已经把某个索引
改成了更多列的版本），重放中间某个引用旧索引结构的迁移会报这个错。`schema_migrations` 记录必须
如实反映这个库的真实历史，插错了、跳过了不该跳过的，都可能触发这类报错。处理方式：把报错的这个
文件、以及所有更靠后但实际上也已经生效的文件，一并加进 `schema_migrations` 基线（标记已应用，
不重放），而不是硬跑脚本。

**`db-migrate.sh` 报 `postgres not ready`**

确认 `docker compose ps` 里 postgres 服务是 `healthy` 状态；`PG_SERVICE`/`PG_USER`/`PG_DB`
是否和目标 compose 项目里的实际配置一致（见第 4 节）。
