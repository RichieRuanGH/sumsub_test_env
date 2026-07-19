# sumsub-fireblocks-auth

Sumsub / Fireblocks / Travel Rule 相关能力,封装为 NestJS 风格的模块(`XxxModule.forRoot()` + `XxxService`),
框架无关、零 DI 依赖,可作为独立 npm 包被其他系统(Nest / Express / 脚本)直接集成调用。

Sumsub / Fireblocks / Travel Rule capabilities, packaged as NestJS-style modules (`XxxModule.forRoot()` + `XxxService`).
Framework-agnostic, no DI container required — usable directly by any consuming system (Nest, Express, a script) once published/installed.

## 模块清单 / Module list

| 模块 / Module | 说明 / What it does | 依赖 / Depends on |
|---|---|---|
| `SumsubAuthModule` | Sumsub HMAC 签名 + HTTP client | — |
| `FireblocksAuthModule` | Fireblocks RS256 JWT 签名 + HTTP client | — |
| `DatabaseModule` | Postgres 连接池封装 | — |
| `ApplicantModule` | Sumsub Applicant 查找/创建(KYC/KYB) | `SumsubAuthModule` |
| `TravelRuleModule` | Travel Rule 提交(出金分支1/2 + 入金 After Deposit) | `SumsubAuthModule` |
| `WalletAddressModule` | Sumsub 钱包地址白名单/关联 | `SumsubAuthModule` |
| `CounterpartyProfileModule` | 出金受益人档案存取(Postgres) | `DatabaseModule` |
| `VaspDirectoryModule` | Sumsub VASP 目录本地缓存 | `SumsubAuthModule`, `DatabaseModule` |
| `FreezeCoordinationModule` | TR 状态变更 → Fireblocks 冻结/解冻联动 | `FireblocksAuthModule`, 调用方注入的 store |
| `NotificationModule` | Travel Rule 邮件通知(nodemailer) | — |

**没有被封装进这个包的部分,以及为什么 / What's deliberately NOT in this package:**
宿主项目里还有几类文件保持不变,继续留在 `src/services/` 而不是 `modules/`:
The host project keeps a few kinds of files as-is in `src/services/`, not moved into `modules/`:
- 纯进程内存状态(`freeze-store.js`、`tr-hash-sync-store.js`、`event-log-store.js` 等,均为裸 `Map`/数组):
  这是这套 Travel Rule webhook 异步协调机制的私有状态,重启即丢失,不构成可被外部系统调用的 API。
  Pure in-process state (`freeze-store.js`, `tr-hash-sync-store.js`, `event-log-store.js`, etc. — plain
  `Map`s/arrays): private state for this app's async webhook reconciliation, lost on restart, not a
  meaningful API for external systems to call.
- `fireblocks-transaction-service.js`(Fireblocks Webhook 主流程编排):这是宿主项目自己的业务工作流,
  组合调用了本包的多个模块,而不是一个可复用的通用能力。
  `fireblocks-transaction-service.js` (the Fireblocks-webhook orchestration flow): this is the host
  app's own business workflow, composed from several of this package's modules — not itself a
  reusable generic capability.

## 目录结构 / Layout

```
modules/
├── package.json
├── index.js                        # 包入口,统一导出所有模块
└── src/
    ├── _shared/resolve-sumsub.js   # 内部工具:统一解析 sumsub 依赖(单实例 or 多环境 registry)
    ├── sumsub-auth/                # HMAC 签名 + HTTP 方法 (get/post/patch/delete)
    ├── fireblocks-auth/            # RS256 JWT 签名 + HTTP 方法 (get/post)
    ├── database/                   # Postgres Pool 封装 (query/isConfigured)
    ├── applicant/                  # getApplicant / findApplicant / getOrCreateApplicant
    ├── travel-rule/                # submitTravelRuleAutomated / initWebSDKToken / ...
    ├── wallet-address/             # importWalletAddresses / linkWalletToApplicant
    ├── counterparty-profile/       # findProfile / saveProfile (Postgres)
    ├── vasp-directory/             # refreshVaspCache / listCachedVasps
    ├── freeze-coordination/        # handleTrStatusChange
    └── notification/               # sendOutboundManualEmail / sendTransactionEmail

每个子目录都是同样的三件套 / each subdirectory follows the same three-file shape:
    <name>.service.js   # 实际逻辑,纯 class,无框架依赖 / the actual logic, a plain class, no framework dependency
    <name>.module.js     # Nest 风格 forRoot() 工厂 / Nest-style forRoot() factory
    index.js              # 重新导出 Module + Service / re-exports Module + Service
```

## 安装 / Install

本包尚未发布到公共 npm registry(见下方"发布与集成建议")。当前可通过以下方式之一引入:

This package is not published to the public npm registry yet (see "Publishing" below). Use one of:

```bash
# 1) 同一仓库内直接相对引用(本仓库当前的用法)
# 1) Direct relative require within this same repo (how it's used today)
require('../../modules')

# 2) 作为本地 file: 依赖安装到另一个项目
# 2) Install into another project as a local file: dependency
npm install /absolute/path/to/sumsub_test_env/modules

# 3) 发布到私有 registry 后正常安装(推荐用于跨系统集成,见下文)
# 3) Once published to a private registry, install normally (recommended for cross-system use)
npm install sumsub-fireblocks-auth
```

## 用法 / Usage

### Sumsub

```js
const { SumsubAuthModule } = require('sumsub-fireblocks-auth');

// 单环境 / single environment
const { service: sumsub } = SumsubAuthModule.forRoot({
  appToken : process.env.SUMSUB_APP_TOKEN,
  secretKey: process.env.SUMSUB_SECRET_KEY,
  apiUrl   : process.env.SUMSUB_API_URL, // 可选,默认 https://api.sumsub.com
});

const applicant = await sumsub.get(`/resources/applicants/${id}/one`);

// 多环境(sandbox / production 并存,按 envName 动态取用)
// multi-environment (sandbox / production side by side, resolved by envName)
const registry = SumsubAuthModule.forEnvironments(
  {
    sandbox   : { appToken: process.env.SUMSUB_APP_TOKEN_SANDBOX,    secretKey: process.env.SUMSUB_SECRET_KEY_SANDBOX },
    production: { appToken: process.env.SUMSUB_APP_TOKEN_PRODUCTION, secretKey: process.env.SUMSUB_SECRET_KEY_PRODUCTION },
  },
  'sandbox', // defaultEnv
);
await registry.get('production').post('/resources/applicants', body);
```

### Fireblocks

```js
const { FireblocksAuthModule } = require('sumsub-fireblocks-auth');

const { service: fireblocks } = FireblocksAuthModule.forRoot({
  apiKey        : process.env.FIREBLOCKS_API_KEY,
  privateKeyPath: process.env.FIREBLOCKS_SECRET_KEY_PATH, // 或直接传 privateKey 字符串 / or pass privateKey string directly
});

await fireblocks.post(`/v1/transactions/${txId}/freeze`);
```

### Applicant / Travel Rule / Wallet Address(共享同一份 Sumsub 凭证 / sharing one set of Sumsub credentials)

三个业务模块的 `sumsub` 参数接受同一种依赖:一个 `SumsubAuthService` 实例(单环境),或
`SumsubAuthModule.forEnvironments()` 返回的 registry(多环境)。推荐只解析一次凭证,
把同一个 registry 传给所有需要它的模块 —— 这正是 Nest 里"一个 provider 被多个模块注入"的用法。

All three business modules accept the same shape for their `sumsub` option: either a single
`SumsubAuthService` instance, or the registry returned by `SumsubAuthModule.forEnvironments()`.
Resolve credentials once and pass the same registry into every module that needs it — this
mirrors Nest's "one provider injected into multiple modules" pattern.

```js
const {
  SumsubAuthModule, ApplicantModule, TravelRuleModule, WalletAddressModule,
} = require('sumsub-fireblocks-auth');

const sumsub = SumsubAuthModule.forEnvironments(
  {
    sandbox   : { appToken: process.env.SUMSUB_APP_TOKEN_SANDBOX,    secretKey: process.env.SUMSUB_SECRET_KEY_SANDBOX },
    production: { appToken: process.env.SUMSUB_APP_TOKEN_PRODUCTION, secretKey: process.env.SUMSUB_SECRET_KEY_PRODUCTION },
  },
  'sandbox',
);

const { service: applicants } = ApplicantModule.forRoot({
  sumsub: sumsub,
  kycLevelIndividual: 'basic-kyc-level',
  kycLevelCompany   : 'basic-kyb-level',
});
const { created, applicant } = await applicants.getOrCreateApplicant('user-123', { type: 'individual' });

const { service: travelRule } = TravelRuleModule.forRoot({ sumsub, trLevelName: 'travel-rule-sdk' });
await travelRule.initWebSDKToken('user-123', { fromWallet, toWallet, amount: 10, currencyCode: 'ETH', direction: 'out', txnId });

const { service: walletAddressBook } = WalletAddressModule.forRoot({ sumsub });
await walletAddressBook.importWalletAddresses([{ walletAddress: '0xabc', asset: 'ETH', chain: 'ETH' }]);
```

### Database / Counterparty Profile / VASP Directory(共享同一个 Postgres 连接池 / sharing one Postgres pool)

```js
const {
  DatabaseModule, CounterpartyProfileModule, VaspDirectoryModule,
} = require('sumsub-fireblocks-auth');

const { service: db } = DatabaseModule.forRoot({ connectionString: process.env.DATABASE_URL });

const { service: counterpartyProfiles } = CounterpartyProfileModule.forRoot({ database: db });
const profile = await counterpartyProfiles.findProfile({ applicantId, counterpartyWallet, env: 'sandbox' });

const { service: vaspDirectory } = VaspDirectoryModule.forRoot({ sumsub, database: db });
await vaspDirectory.refreshVaspCache('sandbox');
```

`database` 参数只要满足 `{ isConfigured(): boolean, query(text, params): Promise }` 即可,不一定要用
`DatabaseModule`——比如宿主系统已经有自己的连接池管理,可以直接传一个适配对象。

The `database` option just needs to satisfy `{ isConfigured(): boolean, query(text, params): Promise }`
— you don't have to use `DatabaseModule`; if the host system already manages its own pool, pass in a
thin adapter object instead.

### Freeze Coordination(存储由调用方注入 / storage is injected by the caller)

`FreezeCoordinationModule` 不内置任何存储或事件系统。调用方需要提供:
- `store`:一个 `Map`(或兼容 `.get(key)` 的对象),key → `{ fbTxnId, frozen, unfrozenAt?, trRejectedAt? }`;
  写入这个 store(即"登记一笔待冻结的记录")由调用方在触发冻结时自行完成,本模块只读取 + 原地更新字段。
- `onStatusSync`(可选):冻结状态变化时的回调,用于同步到调用方自己的事件/审计系统。

`FreezeCoordinationModule` ships no storage or eventing of its own. The caller provides:
- `store`: a `Map` (or anything with `.get(key)`), keyed by an id → `{ fbTxnId, frozen, unfrozenAt?, trRejectedAt? }`;
  writing to it (i.e. "registering a pending freeze") is the caller's responsibility when it triggers the freeze — this module only reads and mutates fields in place.
- `onStatusSync` (optional): a callback fired on status change, for syncing into the caller's own event/audit system.

```js
const { FireblocksAuthModule, FreezeCoordinationModule } = require('sumsub-fireblocks-auth');

const { service: fireblocks } = FireblocksAuthModule.forRoot({ apiKey, privateKeyPath });
const freezeStore = new Map(); // 或替换成 Redis/DB 支持的实现 / or swap in a Redis/DB-backed implementation

const { service: freezeCoordination } = FreezeCoordinationModule.forRoot({
  fireblocks: freezeStore.size >= 0 ? fireblocks : null, // 未配置 Fireblocks 时传 null,模块会优雅跳过
  store: freezeStore,
  onStatusSync: (fbTxnId, updates) => console.log('freeze status synced', fbTxnId, updates),
});

// 收到 Sumsub 的 applicantKytTxnApproved / applicantKytTxnRejected webhook 时调用:
// Call this when receiving Sumsub's applicantKytTxnApproved / applicantKytTxnRejected webhook:
await freezeCoordination.handleTrStatusChange(webhookPayload);
```

### Notification

```js
const { NotificationModule } = require('sumsub-fireblocks-auth');

const { service: notify } = NotificationModule.forRoot({
  host: process.env.MAILTRAP_HOST, port: Number(process.env.MAILTRAP_PORT),
  user: process.env.MAILTRAP_USER, pass: process.env.MAILTRAP_PASS,
  fromName: 'Travel Rule System', fromAddress: 'noreply@example.com',
  appBaseUrl: process.env.APP_BASE_URL, sdkTtlSecs: 3600,
});

await notify.sendOutboundManualEmail({ toEmail, toName, sdkToken, amount: 10, currencyCode: 'ETH' });
```

### 在真正的 NestJS 项目中接入 / Wiring into an actual NestJS project

本包不依赖 `@nestjs/*`,接入时用一个真正的 `@Module` 包一层适配即可:

This package has no `@nestjs/*` dependency; wrap it with a real `@Module` when integrating into Nest:

```ts
import { Module } from '@nestjs/common';
import { SumsubAuthModule as RawSumsubAuthModule } from 'sumsub-fireblocks-auth';

@Module({
  providers: [
    {
      provide: 'SUMSUB_AUTH',
      useFactory: () =>
        RawSumsubAuthModule.forRoot({
          appToken: process.env.SUMSUB_APP_TOKEN,
          secretKey: process.env.SUMSUB_SECRET_KEY,
        }).service,
    },
  ],
  exports: ['SUMSUB_AUTH'],
})
export class SumsubModule {}
```

## API Key / 敏感信息的配置与保存 / Configuring & storing secrets

**本包本身不存储任何密钥** —— 所有凭证都通过构造函数参数注入,由调用方负责提供和管理。
**This package never stores secrets itself** — all credentials are injected via constructor params; the caller owns provisioning and storage.

### 本地开发 / Local development
- 密钥只放在 `.env`(已在 `.gitignore` 中排除,`git status` 确认从未被跟踪)。
  Keep secrets only in `.env` (already excluded via `.gitignore`; confirm with `git status` that it's never tracked).
- 提交一份不含真实值的 `.env.example` 供团队成员对齐所需变量名(本包附带见下)。
  Commit a values-free `.env.example` so teammates know which variable names are required (this package ships one, see below).
- Fireblocks 私钥文件权限设为 `600`(仅当前用户可读),不要放进代码仓库:
  Set the Fireblocks private key file to `600` permissions (owner-read only), never commit it to the repo:
  ```bash
  chmod 600 auth/fireblocks_secret.key
  ```

### 生产环境 / Production
- 不要把密钥写进镜像、构建产物或环境变量之外的任何文件。优先使用云厂商的 Secret 管理服务并在
  运行时注入为环境变量:AWS Secrets Manager / Parameter Store、GCP Secret Manager、Vault、
  或容器编排平台自带的 Secret 对象(Kubernetes Secret / Docker Swarm secret)。
  Never bake secrets into images or build artifacts. Prefer a cloud secret manager and inject at
  runtime as env vars: AWS Secrets Manager / Parameter Store, GCP Secret Manager, Vault, or your
  orchestrator's native Secret object (Kubernetes Secret / Docker Swarm secret).
- Fireblocks 私钥若以文件形式挂载,用只读挂载 + 限制权限;若以环境变量形式注入多行 PEM,
  直接传给 `config.privateKey`(本包同时支持 `privateKey` 字符串与 `privateKeyPath` 文件路径)。
  If mounting the Fireblocks private key as a file, mount it read-only with restricted permissions;
  if injecting it as a multi-line PEM env var, pass it straight to `config.privateKey` (this package
  supports both a `privateKey` string and a `privateKeyPath` file path).
- Sandbox 与 Production 凭证使用不同的变量名/不同的 Secret 条目,避免误用生产密钥测试
  (参考 `sumsub-auth.module.js` 的 `forEnvironments()`)。
  Use separate variable names / separate secret entries for sandbox vs. production credentials to
  avoid accidentally testing against production (see `forEnvironments()` in `sumsub-auth.module.js`).
- 定期轮换密钥;Sumsub/Fireblocks 后台均支持吊销旧 Secret Key / API Key 并签发新的。
  Rotate keys periodically; both the Sumsub and Fireblocks dashboards support revoking an old
  secret/API key and issuing a new one.
- 不要把 API Key / Secret 打印到日志中(本包的 service 方法均不会记录凭证本身)。
  Never log API keys/secrets (none of this package's service methods log the credentials themselves).

### 数据库 / SMTP 凭证(CounterpartyProfileModule / VaspDirectoryModule / NotificationModule)
### Database / SMTP credentials

- `DATABASE_URL`(Postgres 连接串)与 SMTP 用户名密码同样只应存在于 `.env` / secret 管理服务中,
  绝不硬编码。生产环境的 Postgres 建议单独开一个只有 `SELECT/INSERT/UPDATE` 权限、无 `DROP/ALTER`
  权限的数据库账号供本包使用,降低凭证泄露后的影响面。
  `DATABASE_URL` (Postgres connection string) and SMTP credentials belong only in `.env` / a secret
  manager, never hardcoded. In production, consider a dedicated Postgres role with only
  `SELECT/INSERT/UPDATE` (no `DROP/ALTER`) for this package's use, to limit blast radius if leaked.
- `DatabaseModule` 也接受一个已创建好的 `pool`(`DatabaseModule.forRoot({ pool })`),这样宿主系统可以
  用自己的连接池管理/加密传输配置(如 `ssl: { rejectUnauthorized: true }`),而不是让本包重新创建一个。
  `DatabaseModule` also accepts an already-created `pool` (`DatabaseModule.forRoot({ pool })`), so the
  host system can supply its own pool with its own TLS config (e.g. `ssl: { rejectUnauthorized: true }`)
  instead of letting this package create a fresh one.
- Mailtrap/SMTP 密码同样走 secret 管理服务;生产环境建议使用发信服务商的 API Key 而非账号密码
  (可降低撞库/密码轮换成本),但本模块目前只实现了 SMTP transport,如需切换 API 方式需自行扩展
  `NotificationService.getMailer()`。
  Mailtrap/SMTP passwords also go through a secret manager; production setups often prefer an
  API-key-based transactional email provider over username/password (lower credential-stuffing
  risk, easier rotation) — this module currently only implements SMTP transport, so switching to
  an API-based provider means extending `NotificationService.getMailer()` yourself.

### 所需环境变量 / Required environment variables

见同目录下的 [`.env.example`](./.env.example)。

See [`.env.example`](./.env.example) in this directory.

## 发布与集成建议 / Publishing & integration recommendation

这个包封装了金融合规相关的认证凭证使用方式(虽不含密钥本身),**不建议发布到公共 npm registry**。
推荐:

This package encapsulates how compliance-sensitive credentials are used (though it holds no secrets
itself) — **publishing to the public npm registry is not recommended**. Prefer:

1. **私有 registry**(GitHub Packages / npm Enterprise / 自建 Verdaccio),`npm publish --registry <private-url>`。
   **A private registry** (GitHub Packages / npm Enterprise / self-hosted Verdaccio).
2. **Git 依赖**:其他系统直接 `npm install git+ssh://git@github.com/<org>/<repo>.git#<tag>`,免去 registry 运维。
   **A git dependency**: other systems `npm install git+ssh://...#<tag>` directly, no registry to run.
3. 版本化发布时锁定 tag/commit,避免消费方意外拉到未测试的 `main` 分支改动。
   Pin consumers to a tag/commit on release so they never silently pick up untested `main` changes.
