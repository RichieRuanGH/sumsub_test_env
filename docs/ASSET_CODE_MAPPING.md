# Fireblocks 资产代码 → 通用币种代码 + 链（对照表机制）

**版本**：v1
**受众**：开发 / 运维 / 合规运营
**最后更新**：2026-11-13
**English**：[ASSET_CODE_MAPPING_EN.md](ASSET_CODE_MAPPING_EN.md)

---

## 1. 背景与目标

Fireblocks 的 webhook 只带内部资产代码（`assetId`），例如 `USDT_ERC20`、`TRX_USDT_S2UZ`、`ETH_TEST5`。
而 Sumsub 对 Travel Rule 里 `currencyCode` / `cryptoChain` 的规范是**通用币种代码和链名**
（`USDT` + `ETH`、`USDT` + `TRX`）。此前项目把 `assetId` 原样同时填进这两个字段，提交到 Sumsub 的是
`currencyCode: USDT_ERC20, cryptoChain: USDT_ERC20`，邮件里展示的也是 `USDT_ERC20`。

本机制把 `assetId` 转换成通用币种代码 + 链，**只在两个出口转换，内部一律不动**：

| | 内容 |
|---|---|
| **转换的出口** | ① 所有发给 Sumsub 的请求体（自动 / 手动出入金提交、WebSDK Token、Wallet Address Book、绑定钱包到 Applicant、入金记录查询过滤条件）；② 所有包含币种/链的邮件 |
| **不转换的内部用途** | 地址簿匹配、白名单冲突判断、自动绑定去重、数据库存储——全部继续用原始 `assetId` |

示例：

| Fireblocks assetId | 币种代码 | 链 | 资产名称 | 链名称 |
|---|---|---|---|---|
| `USDT_ERC20` | USDT | ETH | Tether USD | Ethereum |
| `TRX_USDT_S2UZ` | USDT | TRX | Tether USD | TRON |
| `USDT_BSC` | USDT | BSC | Tether USD | BNB Smart Chain |
| `SOL_USDC_PTHX` | USDC | SOL | USD Coin | Solana |
| `MATIC_POLYGON` | POL | POLYGON | Polygon | Polygon |
| `BASECHAIN_ETH` | ETH | BASE | Ether | Base |
| `ETH_TEST5`（测试网） | ETH | ETH | Test Ether | Ethereum Testnet Sepolia |

---

## 2. 数据模型

迁移文件：`docker/migrations/048_fireblocks_asset_catalog.sql`。

### 2.1 两套公共表（主网 / 测试网），不按 Workspace 分

大部分资产在所有 Workspace 里是同一份（实测两个生产 Workspace 的公共资产 850 个完全一致），所以只按**网络类型**
分成主网、测试网两套，不为每个 Workspace 单独维护。

| 表 | 作用 | 主键 |
|---|---|---|
| `fireblocks_asset_catalog` | 资产表：assetId → 通用币种代码、资产名称、通用链代码、链名称 | `(network_type, asset_id)` |
| `fireblocks_blockchain_catalog` | 链表：区块链 ID → 通用链代码、链名称（单个资产查询时"链的结果也入表"） | `(network_type, blockchain_id)` |
| `fireblocks_asset_catalog_sync` | 每个网络类型最近一次整份刷新的时间 / 结果（判断"每周刷新"） | `network_type` |

资产表的关键列：

| 列 | 含义 | 例 |
|---|---|---|
| `asset_id` | Fireblocks assetId（即 `GET /v1/assets` 的 `legacyId`） | `TRX_USDT_S2UZ` |
| `currency_code` | **通用币种代码**（发给 Sumsub / 邮件里展示） | `USDT` |
| `asset_name` | 资产名称（人工核对用） | `Tether USD` |
| `chain_code` | **通用链代码**（发给 Sumsub / 邮件里展示） | `TRX` |
| `chain_name` | 链名称（人工核对用） | `TRON` |
| `scope` | Fireblocks 返回的 `GLOBAL` / `LOCAL` | `GLOBAL` |
| `source` | 这条记录怎么来的：`bulk`（整份刷新）/ `single`（单个资产查询） | `bulk` |
| `workspace_id` | 取到这条记录的 Workspace（来源追溯） | |

### 2.2 数据来源

| 内容 | Fireblocks 接口与字段 |
|---|---|
| 币种代码 | `GET /v1/assets` → `displaySymbol` |
| 资产名称 | `GET /v1/assets` → `displayName` |
| 链代码 | `GET /v1/blockchains` → `legacyId`（如 `TRX`、`ETH`、`BSC`、`SOL`），个别不直观的见下方别名 |
| 链名称 | `GET /v1/blockchains` → `displayName`（如 `TRON`、`Ethereum`） |

链别名（`src/services/asset-code-service.js` 的 `CHAIN_ALIAS`，其余链代码原样使用 Fireblocks 的 `legacyId`）：

| Fireblocks legacyId | 使用的链代码 |
|---|---|
| `BASECHAIN_ETH` | `BASE` |
| `OPT` | `OPTIMISM` |
| `ARB` | `ARBITRUM` |

测试网：链代码先去掉 `_TEST*` 后缀（`ETH_TEST5` → `ETH`，`BASECHAIN_ETH_TEST5` → `BASE`）；测试网原生资产统一映射成对应
主网的代码（`BTC_TEST` 写成 `BTC` + `BTC`，而不是 Fireblocks 的 `tBTC`），见 `NATIVE_ASSETS`。

---

## 3. Workspace 的网络类型（Mainnet / Testnet）

`fireblocks_workspaces.network_type`（`mainnet` / `testnet`）决定该 Workspace 读写哪一套公共表。
**由运营在页面上手动选择，不做 API 探测。**

- **新增 Workspace**：「Fireblocks Workspace 管理」添加表单里**必选**"网络类型"，不选不能提交（后端同样校验，
  新增全新 Workspace 缺失会直接 400，不会去打 Fireblocks）。覆盖已有 Workspace（比如只是轮换密钥）时可以不传，沿用已有值。
- **修改**：列表里"网络类型"一列是下拉框，改完立即生效（`PATCH /api/fireblocks/workspaces/:id`，body 里只传
  `{ "networkType": "testnet" }` 即可，不必带 label）。只影响**之后**读写哪套表，已写入的行不迁移、不删除。
- **默认 / 单 Workspace 凭证**（列表里标"默认"的那一行，来自 `.env`）：网络类型由环境变量
  **`FIREBLOCKS_NETWORK_TYPE`** 决定（`mainnet` / `testnet`，缺省或写错一律按 `testnet`），页面上只读展示。
  **生产环境如果默认凭证连的是主网，必须设 `FIREBLOCKS_NETWORK_TYPE=mainnet`。**
- **为什么必须手动选**：三个现有 Workspace 的 `api_url` 全是 `https://api.fireblocks.io`，包括只有测试网资产的那个，
  无法靠 URL 区分；沙盒类 Workspace 的资产目录里只有测试网资产，查主网 assetId 会返回 404。
- **选错了会怎样**：写表前会校验"链类型与网络类型一致"（主网表只收主网链，测试网表只收测试网链）。不一致时**拒绝写表**
  并打 warn 日志（`...网络类型是 mainnet——未写入公共表，请检查该 Workspace 的网络类型是否选对`）；整份刷新时如果一条都没
  写进去，记为刷新失败（`fireblocks_asset_catalog_sync.last_error`），不会记成"刷新成功"。
  所以选错不会污染公共表，只会表现为"这个 Workspace 的资产转换不生效、日志有 warn"，改对即可。

---

## 4. 查询顺序与刷新

```
转换（convert）永远是同步的，只读内存镜像，不发任何请求
        │
        ▼  公共表里有 → 直接用
        ▼  没有 ↓
收到 webhook 时（ensureAsset）：按该 Workspace 的网络类型，调用 Fireblocks 单个资产接口
   GET /v1/assets/{id}            ← 1 次
   GET /v1/blockchains/{id}       ← 1 次（链表里已有这条链则不查）
   查到 → 写入对应网络类型的表（资产 + 链都入表）
   查不到（404）→ 10 分钟内不再重复请求
        │
        ▼  仍然没有 ↓
兜底：内置 NATIVE_ASSETS（常见原生资产）；还认不出就原样返回（不会比转换前更差）并打一条 warn（每个 id 一次）
```

- **启动**：从数据库把两套表载入内存（`loadFromDb()`，在 `app.listen` 之前完成）。**重启不用重拉 Fireblocks。**
- **首次建表**：某个网络类型的表是空的 / 从未刷新过时，从该类型的一个 Workspace 分页批量拉取一次
  （`GET /v1/assets` + `GET /v1/blockchains`）。新增 Workspace 或改网络类型后也会触发一次检查，让首次出现的网络类型马上建表。
- **每周自动刷新**：没有"6 小时整份重载"了。后台每 6 小时检查一次"是否到了该刷新的时候"（**检查本身只读数据库，不发
  Fireblocks 请求**），只有某个网络类型超过 7 天未刷新才真正发请求。刷新失败只记日志，并**退避 24 小时**（定时检查期间不再重试，避免一直失败时反复发请求、刷警告）；新增 Workspace / 修改网络类型会立即重试，不受退避影响。
- **只收 GLOBAL 资产**：整份刷新跳过 Workspace 专属的 `LOCAL` 自定义代币（例如 `AUDU_B6QT1TZK_DP2X`）；这类代币只会在
  "单个资产查询"命中时写入（`scope = 'LOCAL'`，`workspace_id` 记录是哪个 Workspace 查到的）。
- **转换为什么不区分主网/测试网**：出口处（Sumsub 请求体、邮件）拿不到 Workspace 上下文，而主网和测试网的 assetId
  不重叠（实测 0 个交集），所以转换时直接在两套表里按 id 查（先主网后测试网）；网络类型字段只决定"读写哪张表"。

### 4.1 Fireblocks API 请求次数

| 场景 | 请求数 |
|---|---|
| 启动（表已建好） | **0** |
| 稳定运行（表里有的资产） | **0** |
| 首次建表（实测：主网 + 测试网） | 5 次（`/v1/assets` 3 页 + `/v1/blockchains` 2 页），一次性 |
| 每周刷新 | 每个网络类型约 2 到 3 次 |
| 出现表里没有的新资产 | 1 次资产 + 最多 1 次链，之后入表不再请求 |

（改造前：每次启动约 14 次，之后每 6 小时每个 Workspace 再来 3 到 4 次。）
进程内累计次数可通过状态接口核对，见第 6 节。

---

## 5. 转换规则

`convert(currencyCode, cryptoChain)`（`src/services/asset-code-service.js`）：

| 输入 | 结果 |
|---|---|
| 表里认不出的 `currencyCode`（如手填 `USDT` + `TRX`） | **原样返回**，手填值不受影响 |
| 复合 assetId（`USDT_ERC20`、`TRX_USDT_S2UZ`、`ETH_TEST5`：币种 ≠ id） | 币种和链都用表里的值 |
| 普通代码（id 本身就是币种，如 `USDC`、`ETH`） | 币种不变；用户显式填了通用链就保留；链等于币种本身（webhook 路径把 assetId 同时填进两个字段）、或原生资产链为空时，才补表里的链 |
| 非原生的普通代码 + 链为空（手填 `USDT`，链留空） | 保持为空，**不替用户猜链**（Fireblocks 自己的 `USDT` id 对应的是 Optimism，会猜错） |

转换是幂等的：对已经转换过的值再转一次，结果不变。

---

## 6. 运维

### 6.1 状态与手动刷新

| 接口 | 作用 |
|---|---|
| `GET /api/fireblocks/asset-catalog/status` | 两套表在内存里的资产/链数量、最近一次整份刷新的时间 / Workspace / 条数 / 失败原因，以及本进程累计的 Fireblocks 请求次数（`assetsPages` / `blockchainsPages` / `singleAsset` / `singleBlockchain` / `fullRefreshes`） |
| `POST /api/fireblocks/asset-catalog/refresh` | body `{ "networkType": "mainnet" \| "testnet" }`，立刻整份刷新一个网络类型（平时不需要，用于 Fireblocks 刚改了某个资产符号时临时核对） |

直接核对表内容：

```sql
SELECT network_type, asset_id, currency_code, asset_name, chain_code, chain_name
  FROM fireblocks_asset_catalog WHERE asset_id IN ('TRX_USDT_S2UZ', 'USDT_ERC20');
SELECT * FROM fireblocks_asset_catalog_sync;
```

### 6.2 日志关键字（`[AssetCode]`）

| 日志 | 含义 |
|---|---|
| `已从数据库载入公共表` | 启动载入内存 |
| `整份刷新完成 (原因=initial/weekly/manual …)` | 一次整份刷新，含本进程累计请求次数 |
| `单个资产查询并入 mainnet/testnet 表` | 表里没有、单独查到并写入 |
| `未写入公共表，请检查该 Workspace 的网络类型是否选对` | **网络类型选错了**（链类型与网络类型不一致） |
| `没有任何资产写入 …` | 整份刷新失败，多半也是网络类型选错 |
| `无法识别的 assetId` | 表里没有、单个查询也没查到，按原值提交/展示 |

### 6.3 排查

| 现象 | 原因 / 处理 |
|---|---|
| Sumsub 里仍是 `USDT_ERC20` | 该 assetId 不在表里且单个查询也失败：看日志 `无法识别的 assetId`；确认 Workspace 网络类型选对、凭证可用 |
| 日志反复出现"网络类型选错" | 到 Workspace 管理把网络类型改对 |
| 沙盒类 Workspace 收到主网 id 的 webhook | 沙盒目录里没有主网资产，单个查询 404、10 分钟内不重复；若主网表里已有这个 id 仍可正常转换 |
| 某资产符号 Fireblocks 改名了（如 `MATIC` → `POL`） | 等每周刷新，或手动调 `refresh` 接口 |

---

## 7. 部署 / 升级步骤

1. 部署后跑 `./scripts/db-migrate.sh`（应用 `048_fireblocks_asset_catalog.sql`）。
2. **已有 Workspace 升级后 `network_type` 默认都是 `mainnet`**：到「Fireblocks Workspace 管理」把测试网的 Workspace 改成 Testnet。
3. 默认凭证如果连的是主网：设置 `FIREBLOCKS_NETWORK_TYPE=mainnet`（缺省 `testnet`）。
   - 本地：`.env` / `docker-compose.yml`（已透传）。
   - **EC2（GitLab dev）**：`.env` 每次部署都由 `scripts/render-env-from-secrets.sh` 从 Secrets Manager 重新生成，
     所以要在 **`APP_SETTINGS` 密钥的 JSON 里加 `"FIREBLOCKS_NETWORK_TYPE": "mainnet"`**（脚本已支持，缺省 `testnet`）；
     直接改 EC2 上的 `.env` 会在下次部署被覆盖。
4. 重启应用。启动后约 60 秒做第一次检查，自动为还没建表的网络类型建表（几次请求，日志里能看到
   `整份刷新完成 (原因=initial …)`）。
5. 用 `GET /api/fireblocks/asset-catalog/status` 或上面的 SQL 核对。

**EC2 部署顺序的兼容**：`scripts/ec2-remote-deploy.sh` 是先 `docker compose up -d` 启动新应用、**再**跑 `db-migrate.sh`，
所以新应用启动的头几秒，迁移 048 还没执行。已做兼容：
- 读取 Workspace 缓存时如果 `network_type` 列还不存在（PostgreSQL 错误 42703），退回不带该列的旧查询，Workspace 不会"丢失"，
  网络类型暂按 `mainnet`，迁移跑完后下次重启 / 重新加载就是真实值；
- 公共表载入失败不阻止启动，第一次检查（启动后约 60 秒）会先补载一次；
- 迁移完成前不会写任何资产表（写入失败只记日志，不影响 webhook 处理）。

**首次建表选哪个 Workspace**：已有 Workspace 升级后都是 `mainnet`，其中可能混着实际是测试网、还没来得及改的。首次建表会
按顺序逐个尝试该类型下的 Workspace，**第一个成功就停**；全部失败才记为刷新失败（`last_error`），所以即使第一个选错也不会白白失败。

> 迁移文件提交后视为不可变；如需调整表结构，新建下一个编号的迁移文件。

---

## 8. 已知限制与注意事项

- **链代码是我们按 Fireblocks 的 `legacyId` 加少量别名定的**，Sumsub 沙盒对 `cryptoChain` 几乎不校验，我们无法验证它的标准取值。
  如果 Sumsub 要求特定写法，改 `CHAIN_ALIAS` / `NATIVE_ASSETS` 后手动刷新即可。
- **以下是 Fireblocks 数据本身的特点，原样使用，没有做修正**：`TON` 的符号是 `GRAM`；`USDT_AVAX` 是跨链桥接版，符号是
  `USDT.e`；Fireblocks 自己的 `USDT` id 对应 Optimism，所以是 `USDT` + `OPTIMISM`；部分代币符号带小写（`aLINK`、`cUNI`、`wDGLD`）；
  `MATIC_POLYGON` 现在叫 `POL`。
- **`LOCAL`（Workspace 专属）代币写进了公共表**，只是用 `scope = 'LOCAL'` 标记。随机后缀的 id（`AUDU_B6QT1TZK_DP2X`）不会冲突，
  但 `NFT1`、`CUNI` 这类简短 id 理论上可能在不同 Workspace 里指向不同代币——目前只有一个 Workspace 查到过，没有实际冲突。
- **修改 Workspace 网络类型不会迁移已写入的行**，也不会删除（它们是按资产本身记的）。
- **地址簿"同资产优先"排序有轻微副作用**：之后从 Sumsub 记录里读到的币种是通用代码（`USDT`），而地址簿里存的是 assetId
  （`USDT_ERC20`），`findEntryByWallet` 的 `currencyCode` 优先匹配在这种情况下不命中（主要在
  `src/services/unhosted-wallet-service.js`）。同一地址只有一条记录时无影响。
- **没有改的地方**：对手方确认页（counterparty-confirm 网页）和后台各页面里显示的仍是 assetId；前端表单里预填的 ETH / USDT 默认值；
  `direct-submission-service.js` 里 `cryptoChain || ''`（链为空会提交空字符串）。
- 表是空 + Fireblocks 暂时不可用时，转换退回内置原生资产表（ETH、BTC、TRX、SOL、XRP、BNB、POL 及测试网对应），其余原样通过。

---

## 9. 相关文件

| 文件 | 作用 |
|---|---|
| `src/services/asset-code-service.js` | 转换、查询顺序、整份刷新、每周调度、单个资产查询、状态；头部有完整注释 |
| `src/services/asset-catalog-persistence-service.js` | 三张表的 SQL |
| `modules/src/_shared/asset-resolver.js` | 出口挂钩（模块本身不依赖 Fireblocks，默认原样返回） |
| `modules/src/travel-rule/travel-rule.service.js` | 出金分支 1/2、入金 After Deposit / WebSDK、入金查询、Wallet Address Book 导入 |
| `modules/src/wallet-address/wallet-address.service.js` | 导入 / 绑定钱包到 Applicant |
| `modules/src/notification/notification.service.js` | 所有带币种/链的邮件 |
| `src/services/direct-submission-service.js`、`src/routes/tr-routes.js`、`src/services/company-client-service.js` | 手动提交、手动 SDK Init、钱包地址簿 |
| `src/services/fireblocks-transaction-service.js`、`src/index.js` | webhook 到达时调用 `ensureAsset()`；启动时载入表、启动每周刷新检查 |
| `src/services/fireblocks-workspace-service.js`、`src/routes/fireblocks-routes.js`、`public/js/travel-rule.js` | Workspace 网络类型：存储 / 接口 / 页面 |
| `docker/migrations/048_fireblocks_asset_catalog.sql` | 表结构与 Workspace 新字段 |
| `tests/asset-code.test.js`、`tests/asset-catalog.test.js`、`tests/workspace-network-type.test.js` | 单元测试 |
