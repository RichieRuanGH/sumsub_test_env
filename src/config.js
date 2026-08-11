require('dotenv').config();
const fs = require('fs');
const path = require('path');

// Fireblocks Sandbox webhook signing public key.
// Replace with Production public key when going live.
const FIREBLOCKS_SANDBOX_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAw+fZuC+0vDYTf8fYnCN6
71iHg98lPHBmafmqZqb+TUexn9sH6qNIBZ5SgYFxFK6dYXIuJ5uoORzihREvZVZP
8DphdeKOMUrMr6b+Cchb2qS8qz8WS7xtyLU9GnBn6M5mWfjkjQr1jbilH15Zvcpz
ECC8aPUAy2EbHpnr10if2IHkIAWLYD+0khpCjpWtsfuX+LxqzlqQVW9xc6z7tshK
eCSEa6Oh8+ia7Zlu0b+2xmy2Arb6xGl+s+Rnof4lsq9tZS6f03huc+XVTmd6H2We
WxFMfGyDCX2akEg2aAvx7231/6S0vBFGiX0C+3GbXlieHDplLGoODHUt5hxbPJnK
IwIDAQAB
-----END PUBLIC KEY-----`;

// Sandbox 凭证：优先使用 _SANDBOX 后缀变量，否则回退到原有不带后缀的变量
// Sandbox credentials: prefer _SANDBOX-suffixed vars, otherwise fall back to the original unsuffixed vars
const SANDBOX_API_URL    = process.env.SUMSUB_API_URL_SANDBOX    || process.env.SUMSUB_API_URL || 'https://api.sumsub.com';
const SANDBOX_APP_TOKEN  = process.env.SUMSUB_APP_TOKEN_SANDBOX  || process.env.SUMSUB_APP_TOKEN;
const SANDBOX_SECRET_KEY = process.env.SUMSUB_SECRET_KEY_SANDBOX || process.env.SUMSUB_SECRET_KEY;

// Production 凭证：上线前需在 .env 中配置，未配置时该环境在前端会显示为"未配置"
// Production credentials: must be configured in .env before going live; if unset, the frontend shows this environment as "not configured"
const PROD_API_URL    = process.env.SUMSUB_API_URL_PRODUCTION || 'https://api.sumsub.com';
const PROD_APP_TOKEN  = process.env.SUMSUB_APP_TOKEN_PRODUCTION;
const PROD_SECRET_KEY = process.env.SUMSUB_SECRET_KEY_PRODUCTION;

// 多 Workspace Fireblocks 凭证：从 JSON 配置文件加载，key 为 Fireblocks webhook payload 顶层的
// `workspaceId` 字段（真实格式示例：{ eventType, resourceId, workspaceId, data:{...} }）。
// 文件不存在时优雅降级为单 workspace 模式（沿用下方 apiKey/secretKeyPath），不影响现有部署。
// Multi-workspace Fireblocks credentials: loaded from a JSON config file, keyed by the top-level
// `workspaceId` field of the Fireblocks webhook payload (real format example:
// { eventType, resourceId, workspaceId, data:{...} }). Falls back gracefully to single-workspace
// mode (using the apiKey/secretKeyPath below) when the file doesn't exist — no impact on existing deployments.
function loadFireblocksWorkspaces() {
  const configPath = process.env.FIREBLOCKS_WORKSPACES_CONFIG
                      || path.join(__dirname, '..', 'config', 'fireblocks-workspaces.json');
  if (!fs.existsSync(configPath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const list = Array.isArray(raw) ? raw : (raw.workspaces || []);
    const map = {};
    for (const ws of list) {
      if (!ws?.id || !ws?.apiKey) continue;
      map[ws.id] = {
        label: ws.label || ws.id,
        apiKey: ws.apiKey,
        secretKeyPath: path.isAbsolute(ws.secretKeyPath || '')
                       ? ws.secretKeyPath
                       : path.join(__dirname, '..', ws.secretKeyPath || ''),
        apiUrl: ws.apiUrl || 'https://api.fireblocks.io',
      };
    }
    return map;
  } catch (e) {
    console.error(`[config] Fireblocks workspaces 配置文件解析失败 (${configPath}):`, e.message);
    return {};
  }
}

module.exports = {
  sumsub: {
    // 向后兼容字段：index.js 等旧代码直接读取，默认等同 sandbox 环境
    // Backward-compatible fields: read directly by legacy code like index.js, defaults to the sandbox environment
    apiUrl     : SANDBOX_API_URL,
    appToken   : SANDBOX_APP_TOKEN,
    secretKey  : SANDBOX_SECRET_KEY,
    trLevelName: process.env.TR_LEVEL_NAME      || 'travel-rule-sdk',
    sdkTtlSecs : parseInt(process.env.TR_SDK_TTL_SECS) || 3600,

    // Applicant 创建时使用的 KYC/KYB level（按客户类型区分，与 Travel Rule level 无关）
    // KYC/KYB level used when creating an Applicant (differs by customer type, unrelated to the Travel Rule level)
    kycLevelIndividual: process.env.KYC_LEVEL_INDIVIDUAL || 'Level 1: OTC_MS 10.07.26',
    kycLevelCompany   : process.env.KYC_LEVEL_COMPANY    || 'basic-kyb-level OTC',

    // 多环境支持：tr.js 按请求中的 env 参数动态选择
    // Multi-environment support: tr.js dynamically selects based on the env param in the request
    defaultEnv : process.env.SUMSUB_DEFAULT_ENV || 'sandbox',
    // 可选 Travel Rule level 列表（逗号分隔），供前端下拉选择
    // Optional Travel Rule level list (comma-separated), for the frontend dropdown selection
    levelNames : (process.env.TR_LEVEL_NAMES || process.env.TR_LEVEL_NAME || 'travel-rule-sdk')
                   .split(',').map(s => s.trim()).filter(Boolean),
    environments: {
      sandbox: {
        label    : 'Sandbox 测试环境', // Sandbox test environment
        apiUrl   : SANDBOX_API_URL,
        appToken : SANDBOX_APP_TOKEN,
        secretKey: SANDBOX_SECRET_KEY,
      },
      production: {
        label    : 'Production 生产环境', // Production live environment
        apiUrl   : PROD_API_URL,
        appToken : PROD_APP_TOKEN,
        secretKey: PROD_SECRET_KEY,
      },
    },
  },

  fireblocks: {
    // Webhook 签名验证公钥（沙盒/生产不同）
    // Webhook signature verification public key (differs between sandbox/production)
    publicKey: process.env.FIREBLOCKS_PUBLIC_KEY || FIREBLOCKS_SANDBOX_PUBLIC_KEY,
    // REST API 认证（默认/单 workspace 凭证，也作为多 workspace 模式下找不到匹配 workspaceId 时的兜底）
    // REST API authentication (default/single-workspace credentials; also the fallback in
    // multi-workspace mode when no matching workspaceId is found)
    apiKey       : process.env.FIREBLOCKS_API_KEY || null,
    secretKeyPath: process.env.FIREBLOCKS_SECRET_KEY_PATH
                   || path.join(__dirname, '..', 'auth', 'fireblocks_secret.key'),
    apiUrl       : 'https://api.fireblocks.io',
    // 多 workspace 凭证表：{ [workspaceId]: { label, apiKey, secretKeyPath, apiUrl } }
    // Multi-workspace credential table: { [workspaceId]: { label, apiKey, secretKeyPath, apiUrl } }
    workspaces   : loadFireblocksWorkspaces(),
  },

  mail: {
    // Mailtrap（测试模式）：所有邮件都被 Mailtrap 的沙盒 SMTP 拦截进虚拟收件箱，不会真正投递到
    // 任何真实地址——无论 toEmail 是内部默认邮箱还是客户真实邮箱，Mailtrap 都不会送到对方手上。
    // Mailtrap (test mode): every email is intercepted by Mailtrap's sandbox SMTP into a virtual
    // inbox and never actually delivered to any real address — regardless of whether toEmail is
    // the internal default mailbox or a real customer address, Mailtrap never gets it to them.
    host            : process.env.MAILTRAP_HOST         || 'sandbox.smtp.mailtrap.io',
    port            : parseInt(process.env.MAILTRAP_PORT) || 2525,
    user            : process.env.MAILTRAP_USER,
    pass            : process.env.MAILTRAP_PASS,
    fromName        : process.env.EMAIL_FROM_NAME        || 'Travel Rule System',
    fromAddress     : process.env.EMAIL_FROM_ADDRESS     || 'noreply@example.com',
    defaultNotifyEmail: process.env.DEFAULT_NOTIFY_EMAIL,

    // 真实模式：一组独立的 SMTP 凭证，实际投递到 toEmail（本公司客户的真实邮箱）。哪一组生效
    // 由 mail-settings-service.js 里存的运行时开关决定（Travel Rule 页面顶部"📧 邮件模式"切换），
    // 不是静态二选一的环境变量，可在不重启服务的情况下切换。留空则「真实模式」在前端显示为未配置，
    // 切过去也会因 isConfigured() 为 false 而跳过发送并打日志，不会误发。
    // Real mode: a separate set of SMTP credentials that actually delivers to toEmail (the company
    // client's real inbox). Which set is active is controlled by a runtime toggle stored in
    // mail-settings-service.js (the "Email Mode" switch at the top of the Travel Rule page), not a
    // static env-var choice — it can be flipped without restarting the service. Left blank, "real
    // mode" shows as unconfigured in the UI; switching to it will still just skip sending (via the
    // same isConfigured() guard) and log a warning rather than silently misfiring.
    realHost        : process.env.REAL_SMTP_HOST,
    realPort        : parseInt(process.env.REAL_SMTP_PORT) || 587,
    realUser        : process.env.REAL_SMTP_USER,
    realPass        : process.env.REAL_SMTP_PASS,
    realSecure      : process.env.REAL_SMTP_SECURE === 'true',
    realFromName    : process.env.REAL_EMAIL_FROM_NAME    || process.env.EMAIL_FROM_NAME    || 'Travel Rule System',
    realFromAddress : process.env.REAL_EMAIL_FROM_ADDRESS || process.env.EMAIL_FROM_ADDRESS || 'noreply@example.com',

    // 「真实模式」具体走哪种投递方式：'smtp'（默认，即上面 realHost 等字段）或 'graph'
    // （Microsoft Graph API，见 modules/src/notification/graph-mail-transport.js）。公司 M365 租户
    // 一旦禁用了 SMTP AUTH，nodemailer 走 SMTP 协议本身就走不通，官方替代方案是 Graph API 的
    // sendMail 接口（HTTPS + OAuth2 client credentials，不依赖 SMTP 协议）。申请好 Azure AD App
    // Registration（Mail.Send 应用程序权限）后，把这个变量切成 'graph' 即完成切换，不需要再改代码；
    // 在拿到凭证之前保持 'smtp' 默认值，行为与改动前完全一致。
    // Which delivery method "real mode" actually uses: 'smtp' (default, the realHost fields above) or
    // 'graph' (Microsoft Graph API, see modules/src/notification/graph-mail-transport.js). Once a
    // company M365 tenant disables SMTP AUTH, nodemailer's SMTP protocol simply can't get through —
    // the official replacement is Graph API's sendMail endpoint (HTTPS + OAuth2 client credentials,
    // no dependency on the SMTP protocol). After provisioning an Azure AD App Registration (Mail.Send
    // application permission), flipping this to 'graph' completes the switch with no further code
    // changes; until credentials are provisioned it stays at the 'smtp' default, behaving identically
    // to before this change.
    realTransport     : process.env.REAL_MAIL_TRANSPORT || 'smtp',
    graphTenantId     : process.env.GRAPH_TENANT_ID,
    graphClientId     : process.env.GRAPH_CLIENT_ID,
    graphClientSecret : process.env.GRAPH_CLIENT_SECRET,
    // Graph 用它作为 POST /users/{mailbox}/sendMail 的路径参数——发件人身份由这个邮箱本身决定，
    // 不像 SMTP 的 from 字段那样可以自由指定；默认复用 REAL_EMAIL_FROM_ADDRESS，也可以单独用
    // GRAPH_SENDER_MAILBOX 覆盖（例如实际发信邮箱与"回复显示地址"需要不同时）。
    // Graph uses this as the path parameter for POST /users/{mailbox}/sendMail — the sender identity
    // is fixed to this mailbox, unlike SMTP's freely-settable from field; defaults to reusing
    // REAL_EMAIL_FROM_ADDRESS, or can be overridden independently via GRAPH_SENDER_MAILBOX (e.g. when
    // the actual sending mailbox needs to differ from the displayed reply address).
    graphSenderMailbox: process.env.GRAPH_SENDER_MAILBOX || process.env.REAL_EMAIL_FROM_ADDRESS,
  },

  app: {
    baseUrl      : process.env.APP_BASE_URL   || 'http://localhost:3000',
    port         : parseInt(process.env.PORT) || 3000,
    // Sandbox/Production 各自在 Sumsub Dashboard 里配置的 Webhook Secret 可能不同，但两个环境的
    // Webhook 目前共用同一个接收地址（POST /api/tr/webhook），请求本身不带环境标识，因此校验时
    // 两个 secret 都会尝试，只要匹配其中一个即视为验签通过（见 tr-routes.js 的 webhook 处理器）。
    // 兼容旧的单一 WEBHOOK_SECRET 变量，未设置 _SANDBOX/_PRODUCTION 后缀版本时回退到它。
    // Sandbox/Production may each have a different Webhook Secret configured in the Sumsub Dashboard,
    // but both environments currently share the same receiving endpoint (POST /api/tr/webhook) and
    // the request itself carries no environment marker — so verification tries both secrets and
    // accepts a match against either one (see the webhook handler in tr-routes.js). Falls back to the
    // legacy single WEBHOOK_SECRET variable when the _SANDBOX/_PRODUCTION-suffixed ones aren't set.
    webhookSecretSandbox   : process.env.WEBHOOK_SECRET_SANDBOX    || process.env.WEBHOOK_SECRET,
    webhookSecretProduction: process.env.WEBHOOK_SECRET_PRODUCTION || process.env.WEBHOOK_SECRET,
  },

  // PostgreSQL（可选）：未配置 DATABASE_URL 时，依赖它的模块（db-client.js 等）
  // PostgreSQL (optional): when DATABASE_URL is not configured, modules depending on it (db-client.js, etc.)
  // 均会通过 isConfigured() 优雅降级，不影响现有 Sumsub/Fireblocks 流程
  // will all gracefully degrade via isConfigured(), without affecting existing Sumsub/Fireblocks flows
  database: {
    url: process.env.DATABASE_URL || null,
  },

  // 登录认证 + 手动操作审计日志。AUTH_ENABLED 默认 false——代码全部部署上去但登录墙不生效，
  // 现有的所有页面/接口行为不变；确认在测试环境跑通后再手动切 true 正式启用，不需要等两次发布。
  // Login auth + manual-operation audit log. AUTH_ENABLED defaults to false — all the code ships
  // but the login gate stays inactive, every existing page/endpoint behaves unchanged; flip it to
  // true once verified in a test environment, no need for a second release to turn it on.
  auth: {
    enabled: process.env.AUTH_ENABLED === 'true',
    sessionSecret: process.env.SESSION_SECRET,
    // 闲置超时分钟数：配合 express-session 的 rolling:true（见 index.js），每次请求都会刷新这个
    // 倒计时，只有连续 N 分钟没有任何请求才会话失效——不是"登录后固定 N 分钟到期"。
    // Idle-timeout minutes: combined with express-session's rolling:true (see index.js), every
    // request resets this countdown — the session only expires after N minutes with zero requests,
    // not a flat N minutes after login.
    idleTimeoutMins: parseInt(process.env.SESSION_IDLE_TIMEOUT_MINS) || 5,
    // 公司服务器是否部署在 HTTPS 反向代理（nginx/Caddy 等）之后——目前还不确定，先把功能做完，
    // 用这一个开关同时控制 trust proxy 和 cookie secure 标志，部署时确认了直接改 .env 重启即可
    // 切换，不需要碰代码。
    // Whether the company server sits behind an HTTPS reverse proxy (nginx/Caddy, etc.) — not yet
    // confirmed; the feature is built regardless, gated by this one flag that controls both trust
    // proxy and the cookie secure flag together — once confirmed at deploy time, just flip .env and
    // restart, no code change needed.
    behindReverseProxy: process.env.BEHIND_REVERSE_PROXY === 'true',
    cookieSecure: process.env.BEHIND_REVERSE_PROXY === 'true',
  },

  // Integral（客户交易账户余额上下分对接，占位凭证——尚未拿到真实账号时 integral-client.js 会
  // 优雅降级为返回明确标记的 stub 数据，不影响上下分功能其余部分（冻结台账/审核队列/前端）可测。
  // Integral (client trading-account balance top-up/withdraw integration, placeholder credentials —
  // until real credentials are available, integral-client.js gracefully degrades to clearly-marked
  // stub data, so the rest of the top-up/withdraw feature — the hold ledger, review queue, frontend —
  // remains testable).
  integral: {
    apiUrl  : process.env.INTEGRAL_API_URL   || null,
    username: process.env.INTEGRAL_USERNAME  || null,
    password: process.env.INTEGRAL_PASSWORD  || null,
  },
};
