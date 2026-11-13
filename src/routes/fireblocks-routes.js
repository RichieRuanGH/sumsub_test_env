'use strict';
/**
 * Fireblocks Webhook 路由
 * Fireblocks webhook routes
 * 路由前缀：/api/fireblocks（挂载于 index.js）
 * Route prefix: /api/fireblocks (mounted in index.js)
 *
 * 本文件只负责 HTTP 层（解析请求、组装响应），业务逻辑全部委托给 services/*。
 * This file only handles the HTTP layer (parsing requests, assembling responses); all business logic is delegated to services/*.
 */
const express      = require('express');
const config        = require('../config');
const trService     = require('../services/travel-rule-service');
const notify         = require('../services/notification-service');
const freezeStore    = require('../services/freeze-store');
const fbEventLog     = require('../services/fb-event-log');
const txnService     = require('../services/fireblocks-transaction-service');
const assetCodeService = require('../services/asset-code-service');
const trHashSync     = require('../services/tr-hash-sync-service');
const fbClient       = require('../services/fireblocks-client');
const workspaceService = require('../services/fireblocks-workspace-service');
const wsAlertLog     = require('../services/fb-workspace-alert-log');
const fbTxnPersist   = require('../services/fb-transaction-persistence-service');
const dbClient       = require('../services/db-client');
const vaultAddressService = require('../services/fireblocks-vault-address-service');
const whitelistAddressService = require('../services/fireblocks-whitelist-address-service');
const incomingReqPersist  = require('../services/incoming-request-persistence-service');
const companyClientService = require('../services/company-client-service');
const trApplicationNotify = require('../services/tr-application-notify-service');
const vaultAssetLog       = require('../services/fb-vault-asset-log');
const whitelistWalletAssetLog = require('../services/fb-whitelist-wallet-asset-log');
const { parseWebhookPayload } = require('../webhooks/fireblocks-signature');
const sumsubCredentialService = require('../services/sumsub-credential-service');
const sumsubClient   = require('../services/sumsub-client');
const requestContext = require('../services/sumsub-request-context');
const companyClientPersist = require('../services/company-client-persistence-service');
const inboundFreezePersist = require('../services/inbound-freeze-persistence-service');
const webhookEventPersist = require('../services/fireblocks-webhook-event-persistence-service');
const levelSettings = require('../services/level-settings-service');

const router = express.Router();

// 把 handleTransactionCreated 的结果落一条事件到 fbEventLog（真实 Webhook / 模拟测试共用）
// Record the result of handleTransactionCreated as an event in fbEventLog (shared by real webhook / mock test)
function recordEvent(result, env, source) {
  if (result.action === 'skipped') return;
  const applicantId = result.applicantId || result.sumsubApplicantId || null;
  const workspaceId = result.txnInfo?.workspaceId || null;
  fbEventLog.add({
    _receivedAt      : new Date().toISOString(),
    txnInfo          : result.txnInfo,
    action           : result.action,
    applicantId,
    trTxnId          : result.trTxnId     || null,
    trStatus         : result.trStatus    || null,
    frozen           : result.frozen      || false,
    frozenAt         : result.frozenAt    || null,
    sdkToken         : result.sdkToken    || null,
    emailSent        : result.emailSent   || false,
    emailTo          : result.emailTo     || null,
    // 事件所属的 Fireblocks workspace（来自 webhook payload 顶层 workspaceId），
    // 供 /freeze /unfreeze 手工接口在未显式传入 workspaceId 时反查使用的凭证
    // The Fireblocks workspace this event belongs to (from the webhook payload's top-level
    // workspaceId), used by the manual /freeze /unfreeze endpoints to look up which
    // credentials to use when workspaceId isn't explicitly passed
    workspaceId,
    // 命中已登记但未通过（未确认归属/被拒绝/仍待定）的预检记录后资金仍到账 —— 合规违规场景，
    // 前端需要醒目标红并提示人工确认解冻或放行（见 incoming-transfer-service.js 设计）
    // Funds arrived despite matching an already-registered but non-passing (unconfirmed/
    // rejected/still-pending) precheck record — a compliance-violation scenario the frontend must
    // highlight prominently and prompt for manual unfreeze/release confirmation
    complianceFlag   : result.complianceFlag || false,
    env,
    source,
  });

  // 持久化到数据库（best-effort，未配置/失败时内部静默跳过，不 await——不阻塞响应）
  // Persist to the database (best-effort; silently skipped internally when unconfigured/failing —
  // not awaited, so it never blocks the response)
  const ti = result.txnInfo || {};
  fbTxnPersist.upsert({
    txnId       : ti.txnId,
    workspaceId,
    direction   : ti.direction,
    action      : result.action,
    amount      : ti.amount,
    currencyCode: ti.currencyCode,
    cryptoChain : ti.cryptoChain,
    fromWallet  : ti.fromWallet,
    toWallet    : ti.toWallet,
    userId      : ti.userId,
    userEmail   : ti.userEmail,
    applicantId,
    trTxnId     : result.trTxnId  || null,
    trStatus    : result.trStatus || null,
    frozen      : result.frozen   || false,
    frozenAt    : result.frozenAt || null,
    emailSent   : result.emailSent || false,
    emailTo     : result.emailTo   || null,
    complianceFlag: result.complianceFlag || false,
    env,
    source,
  });
}

// 记录一条「收到未配置 Workspace 的事件」告警，供前端 Workspace 面板提示运营去补配凭证。
// 未匹配到凭证时冻结/解冻会静默回退到默认凭证（大概率因 txnId 不存在于该 workspace 而失败），
// 因此这里主动告警比等冻结失败再排查更及时。
// Records a "received event for an unconfigured workspace" alert, so the frontend Workspace panel
// can prompt an operator to add the missing credentials. When no match is found, freeze/unfreeze
// silently falls back to the default credentials (which will likely fail since the txnId doesn't
// belong to that workspace) — proactively alerting here is faster than waiting to debug a failed freeze.
function checkKnownWorkspace(workspaceId, meta = {}) {
  if (!workspaceId || fbClient.isKnownWorkspace(workspaceId)) return;
  console.warn(`[FB] ⚠️ 收到未配置 Workspace 的事件: workspaceId=${workspaceId}`);
  wsAlertLog.add({ _receivedAt: new Date().toISOString(), workspaceId, ...meta });
}

// ════════════════════════════════════════════════════════
// 路由：POST /api/fireblocks/webhook（真实 Fireblocks 推送）
// Route: POST /api/fireblocks/webhook (real Fireblocks push)
// ════════════════════════════════════════════════════════
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  // 先立即返回 200，防止 Fireblocks 因超时重发
  // Return 200 immediately first, to prevent Fireblocks from retrying due to timeout
  res.json({ success: true, received: true });

  try {
    const rawBody   = req.body;
    const signature = req.headers['fireblocks-signature'];
    const rawStr    = Buffer.isBuffer(rawBody) ? rawBody.toString() : JSON.stringify(rawBody);

    const { eventType, isCreate, isCompleted, isVaultAssetAdded, isWalletAssetAdded, isWalletAssetRemoved, data, resourceId, workspaceId, webhookId } = parseWebhookPayload(rawBody);

    // 提前解析这条事件归属哪个 Sumsub 环境（复用 isCreate/isVaultAssetAdded 分支本来就要做的
    // workspaceId → 绑定凭证解析，顺带把"是否 production"这个判断结果提到签名校验之前）——
    // 解析出的 boundCred/envName 下面会继续传给对应分支复用，不再重复查询。
    // Resolves which Sumsub environment this event belongs to up front (reusing the same
    // workspaceId -> bound-credential lookup the isCreate/isVaultAssetAdded branches already need
    // to do, and using that result to decide "is this production" before signature checking).
    // The resolved boundCred/envName are passed down to reuse in those branches below, avoiding a
    // duplicate query.
    const boundCred = await sumsubCredentialService.resolveForWorkspace(workspaceId);
    const envName   = boundCred ? boundCred.env : config.sumsub.defaultEnv;

    // ── Webhook 验证策略（2026-08-26 重新设计，见 src/webhooks/fireblocks-signature.js 头部
    // 注释——原来 2026-08-19 那次 C-02 修复做的是"RSA 签名 strict/lenient 判定"，排查一次入站
    // webhook 一直被拒绝的问题时发现那套验证用的公钥其实是 Fireblocks Co-Signer Callback
    // Handler 的公钥，从来不是 Workspace Webhook 该用的东西——Fireblocks 的 Workspace Webhook
    // 请求头里根本不带任何签名，那道校验从项目一开始就在等一个不会出现的东西，实测本地这次会话
    // 收到的每一条真实 webhook `signature` 都是 absent。
    //
    // 改用 payload 里的 webhookId 字段（Fireblocks 对"这个 workspace 配置的这条 webhook 订阅"
    // 分配的固定 ID，同一订阅下的每次事件都相同，经用户实测确认）跟 Workspace 管理里登记的值
    // 比对——这是唯一还剩下的、真正能用来验证"这条请求确实来自我们自己在 Fireblocks 后台配置的
    // 那条 webhook"的字段。功能上更接近共享密钥而非密码学签名（拿到过一条真实 payload 就能拿到
    // 这个值），但仍然强制要求：查不到这个 workspace 登记的 webhookId、或者对不上，一律拒绝——
    // 延续 C-02 的"无法确认安全就从严"原则，不再有任何"sandbox 就宽松放行"的例外分支。
    //
    // Webhook verification policy (redesigned 2026-08-26, see the header comment on
    // src/webhooks/fireblocks-signature.js) — the original 2026-08-19 C-02 fix implemented an RSA
    // signature strict/lenient check; while debugging a persistently-rejected inbound webhook, the
    // public key that check used turned out to belong to Fireblocks' Co-Signer Callback Handler,
    // never the right key for Workspace Webhooks — Fireblocks Workspace Webhooks carry no signature
    // header at all, so that check had been waiting on something that would never arrive since the
    // project's inception; confirmed in practice that every real webhook received locally this
    // session had `signature` absent.
    //
    // Replaced with a comparison of the payload's webhookId field (the fixed ID Fireblocks assigns
    // to "this workspace's configured webhook subscription," constant across every event from that
    // subscription — user-verified) against the value registered in Workspace management — the only
    // field left that can genuinely verify "this request really came from the webhook we ourselves
    // configured in the Fireblocks console." Functionally closer to a shared secret than a
    // cryptographic signature (observing one real payload reveals the value), but still enforced
    // strictly: no registered webhookId for this workspace, or a mismatch, is rejected outright —
    // carrying forward C-02's "cannot confirm safety → reject" principle, with no more
    // "sandbox → lenient" exception branch of any kind.
    const registeredWorkspace = workspaceService.getCachedCreds(workspaceId);
    const expectedWebhookId = registeredWorkspace?.webhookId || null;
    const webhookIdValid = !!expectedWebhookId && !!webhookId && expectedWebhookId === webhookId;

    console.log(`[FB] Webhook ID 校验 | workspaceId=${workspaceId || '(none)'} | boundCred=${boundCred ? `${boundCred.clientId}/${boundCred.env}` : '(unresolved)'} | expected=${expectedWebhookId ? '(已配置)' : '(未配置)'} | received=${webhookId || '(none)'} | valid=${webhookIdValid}`);

    if (!webhookIdValid) {
      console.error(`[FB] 🚨 webhookId 缺失或不匹配，拒绝处理 (workspaceId=${workspaceId || '-'}, clientId=${boundCred?.clientId || '-'}, env=${envName})`);
      return;
    }
    console.log('[FB] Webhook ID 验证通过 ✅');

    console.log(`[FB] 收到事件: ${eventType} | resourceId=${resourceId || '-'} | id=${data?.id || '-'} | workspaceId=${workspaceId || '-'}`);
    checkKnownWorkspace(workspaceId, { eventType, resourceId, txnId: data?.id || resourceId || null, source: 'real' });

    // Webhook 去重认领：Fireblocks 会因超时/运营手动 resend 而重发同一个历史事件（顺序重发），
    // 也可能出现两份相同事件几乎同时到达（并发重复投递）——后者"先查状态再处理"的写法无法防住，
    // 因为两个请求都会在对方写库之前查到"还没处理过"。这里用一次原子的 INSERT ... ON CONFLICT
    // DO NOTHING 来"认领"事件，同时防住这两种情况：谁先插入成功谁处理，插入失败（说明已被认领）
    // 直接跳过。eventKey 按事件语义（不是原始 payload 字符串）+ 资源 ID 拼接，新旧两种 payload
    // 格式（transaction.created / TRANSACTION_CREATED）会折叠成同一个 key，不会被误判成两个不同
    // 事件。放在签名校验通过之后才做，避免未认证请求恶意抢占一个真实 eventKey、导致后续真正的
    // 重发被误判为重复而被吞掉。
    // （2026-08-19：此处原先说明"不影响 /test/outbound、/test/inbound 两个手动模拟端点"，
    //   那两个端点已随本次安全整改删除，见文件末尾的说明。）
    // Webhook dedup claim: Fireblocks may redeliver the same historical event on timeout or a manual
    // operator resend (sequential redelivery), and two copies of the same event may also arrive
    // nearly simultaneously (concurrent duplicate delivery) — the latter defeats a "check state then
    // process" approach, since both requests can read "not yet processed" before either writes back.
    // This uses one atomic INSERT ... ON CONFLICT DO NOTHING to "claim" the event, guarding against
    // both cases at once: whichever insert succeeds processes it, a failed insert (meaning it was
    // already claimed) skips outright. eventKey is built from the event's semantic category (not the
    // raw payload string) plus the resource id, so the two payload formats (transaction.created /
    // TRANSACTION_CREATED) collapse into the same key instead of being misread as two different
    // events. Placed after signature verification passes, so an unauthenticated request can't
    // maliciously pre-claim a real eventKey and cause a later genuine redelivery to be mistaken for a
    // duplicate and dropped.
    // (2026-08-19: this note previously carved out the /test/outbound and /test/inbound mock
    //  endpoints; both were removed as part of this security cleanup — see the note at the end of
    //  this file.)
    let eventKey = null, eventCategory = null;
    if (isCreate)                { eventCategory = 'create';       eventKey = `create:${resourceId || data.id}`; }
    else if (isCompleted)        { eventCategory = 'completed';    eventKey = `completed:${resourceId || data.id}`; }
    else if (isVaultAssetAdded)  { eventCategory = 'vault_asset';  eventKey = `vault_asset:${data.accountId}:${data.assetId}`; }
    // wallet_asset / wallet_removed 的 eventKey 必须带上地址和 activationTime：同一个 (钱包, 资产)
    // 删除后重新加成新地址，会再发一次 asset.added，旧写法（只有 walletId:assetId）会把它当作重复
    // 事件吞掉（2026-10-12 实测：ETH_TEST5 的新地址因此没有被记录）。地址 + activationTime 一起能区分
    // "同一个事件的重发"（字段完全相同，仍被去重）和"同一地址被删除后又加回来"（activationTime 不同）。
    // The wallet_asset / wallet_removed eventKey must include the address and activationTime: after
    // an asset is removed and re-added under a new address on the same (wallet, asset), another
    // asset.added is sent, and the old format (walletId:assetId only) swallowed it as a duplicate
    // (observed 2026-10-12: ETH_TEST5's new address was never recorded). Address + activationTime
    // together tell "a redelivery of the same event" (identical fields, still deduped) apart from
    // "the same address removed and then added back" (a different activationTime).
    else if (isWalletAssetAdded) {
      eventCategory = 'wallet_asset';
      eventKey = `wallet_asset:${data.walletId}:${data.assetId}:${data.address || ''}:${data.activationTime || ''}`;
    }
    else if (isWalletAssetRemoved) {
      eventCategory = 'wallet_removed';
      eventKey = `wallet_removed:${data.walletId}:${data.assetId}:${data.address || ''}:${data.activationTime || ''}`;
    }

    if (eventKey) {
      const { claimed } = await webhookEventPersist.claim(eventKey, eventCategory, resourceId || data.id || null);
      if (!claimed) {
        console.log(`[FB] 重复 webhook 事件，已忽略 (eventKey=${eventKey})`);
        return;
      }
    }

    try {
      if (isCreate) {
        // envName/boundCred 已在上面统一解析过（供签名校验判断用），这里直接复用
        // envName/boundCred were already resolved above (needed for the signature check), reused directly here
        const run = async () => {
          const result = await txnService.handleTransactionCreated(data, envName, resourceId, workspaceId);
          recordEvent(result, envName, 'real');
          // 2026-09-23：此处原本分派 inbound_precheck_released / inbound_precheck_mismatch 两种
          // 结果的通知邮件。F-19 对手方预检流程已停用，handleTransactionCreated() 不再产生这两个
          // action，分派与对应的通知函数一并移除。详见 fireblocks-transaction-service.js 入金段。
          // 2026-09-23: this used to dispatch notification emails for the
          // inbound_precheck_released / inbound_precheck_mismatch outcomes. The F-19 counterparty
          // precheck flow is retired, handleTransactionCreated() no longer produces either action,
          // so the dispatch and its notify functions were removed together. See the inbound section
          // of fireblocks-transaction-service.js.
        };
        if (boundCred) {
          await sumsubClient.ensureDynamicCredential(boundCred.clientId, boundCred.env);
          await requestContext.runWithClientId(boundCred.clientId, run);
        } else {
          await run();
        }
      } else if (isCompleted) {
        // 出金交易链上确认完成 → 把 txHash 回传更新到对应的 Sumsub Travel Rule 记录
        // Outbound transaction confirmed on-chain → write the txHash back to the corresponding Sumsub Travel Rule record
        // （分支1/2 提交时已在 travel_rule_hash_sync_pending 表登记待同步条目，此处仅补上哈希）
        // (a pending-sync entry was already registered in the travel_rule_hash_sync_pending table when Branch 1/2 submitted; here we just fill in the hash)
        const fbTxnId = resourceId || data.id;
        const txHash  = data.txHash;
        if (!txHash) {
          console.warn(`[FB] 交易已完成但缺少 txHash (fbTxnId=${fbTxnId})，跳过哈希回传`);
        } else {
          await trHashSync.handleTransactionCompleted(fbTxnId, txHash);
        }
      } else if (isVaultAssetAdded) {
        // Vault 账户新挂载了一个资产 → 解析地址+链信息缓存 → 未登记绑定且 workspace 唯一绑定
        // 一个本公司客户时自动绑定 Vault/Payment（同一套 workspaceId → Sumsub 凭证解析逻辑，
        // 复用 isCreate 分支已有的模式，因为自动绑定也会调用 Sumsub payments 接口）
        // A Vault account just had a new asset attached -> resolve address+chain info into the
        // cache -> auto-bind Vault/Payment when unbound and the workspace has exactly one company
        // client (same workspaceId -> Sumsub credential resolution as the isCreate branch above,
        // since auto-binding also calls the Sumsub payments endpoint)
        // envName/boundCred 已在函数顶部统一解析过（供签名校验判断用），这里直接复用
        // envName/boundCred were already resolved at the top of this handler (needed for the signature check), reused directly here
        const run = async () => {
          const result = await companyClientService.handleVaultAssetAddedWebhook(data, workspaceId, envName);
          console.log(`[FB] vault_account.asset.added 处理结果: action=${result.action} vault=${data?.accountId} asset=${data?.assetId}`);
          vaultAssetLog.add({ _receivedAt: new Date().toISOString(), workspaceId, data, env: envName, ...result });
        };
        if (boundCred) {
          await sumsubClient.ensureDynamicCredential(boundCred.clientId, boundCred.env);
          await requestContext.runWithClientId(boundCred.clientId, run);
        } else {
          await run();
        }
      } else if (isWalletAssetAdded) {
        // 白名单钱包（External/Internal）新挂载了一个资产 → 解析链信息缓存 + 联动写入交易对手
        // 地址簿 → 未关联本公司客户且 workspace 唯一绑定一个本公司客户时自动关联。全程不调用
        // Sumsub API（纯本地表操作），不需要 isCreate/isVaultAssetAdded 分支那套凭证解析 +
        // runWithClientId 包裹，env 由 handleWalletAssetAddedWebhook() 内部自行解析
        // （见该函数头部注释）。
        // A whitelisted wallet (External/Internal) just had a new asset attached -> resolve chain
        // info into the cache + write through to the counterparty directory -> auto-link a company
        // client when unlinked and the workspace has exactly one bound. Never calls the Sumsub API
        // (pure local-table operations), so it doesn't need the credential-resolution +
        // runWithClientId wrapping used by the isCreate/isVaultAssetAdded branches — env is resolved
        // internally by handleWalletAssetAddedWebhook() (see that function's header comment).
        const result = await whitelistAddressService.handleWalletAssetAddedWebhook(eventType, data, workspaceId);
        console.log(`[FB] ${eventType} 处理结果: action=${result.action} wallet=${data?.walletId} asset=${data?.assetId}`);
        whitelistWalletAssetLog.add({ _receivedAt: new Date().toISOString(), eventType, workspaceId, data, ...result });
      } else if (isWalletAssetRemoved) {
        // 白名单钱包移除了某个资产地址 → 清理缓存表 + 联动写入的地址簿（source='whitelist'），
        // 只删与事件地址一致的记录，不影响同一 (钱包, 资产) 之后再次 added
        // A whitelisted wallet had an asset address removed -> clean up the cache table + the linked
        // directory rows (source='whitelist'); only records matching the event's address are deleted,
        // so a later added for the same (wallet, asset) is unaffected
        const result = await whitelistAddressService.handleWalletAssetRemovedWebhook(eventType, data, workspaceId);
        console.log(`[FB] ${eventType} 处理结果: action=${result.action} wallet=${data?.walletId} asset=${data?.assetId}`);
        whitelistWalletAssetLog.add({ _receivedAt: new Date().toISOString(), eventType, workspaceId, data, ...result });
      }
      if (eventKey) await webhookEventPersist.markDone(eventKey);
    } catch (dispatchErr) {
      // 标记为 error 而不是删除认领记录——此时已经给 Fireblocks 回过 200，它不会因为这里失败而
      // 重发；保留这行记录供运营排查，与 tr-hash-sync-persistence-service.js 的 markFailed() 是
      // 同一套"失败不删、不自动重试"的约定。
      // （2026-08-19：此处原先建议"需要重跑就用 /test/outbound、/test/inbound 手动模拟"，那两个
      //   端点已删除，见文件末尾说明；现在需要重跑请让 Fireblocks 侧重发该 webhook，
      //   或直接用 /api/tr/proxy 手工补提交。）
      // Marked as error rather than deleted — we've already returned 200 to Fireblocks by this point,
      // so it won't redeliver because of a failure here; the row is kept for ops troubleshooting —
      // the same "keep failures around, don't auto-retry" convention as
      // tr-hash-sync-persistence-service.js's markFailed().
      // (2026-08-19: this previously pointed at the /test/outbound and /test/inbound mocks for a
      //  manual rerun; both were removed — see the note at the end of this file. To rerun now, have
      //  Fireblocks redeliver the webhook, or submit manually via /api/tr/proxy.)
      if (eventKey) await webhookEventPersist.markError(eventKey, dispatchErr.message);
      throw dispatchErr;
    }
  } catch (e) {
    console.error('[FB] Webhook 处理异常:', e.message, e.stack?.split('\n')[1] || '');
  }
});

// ── 重新发送邮件 ─────────────────────────────────────────
// Resend email
router.post('/resend-email', async (req, res) => {
  try {
    const { index = 0, email: overrideEmail } = req.body;
    const event = fbEventLog.at(parseInt(index));
    if (!event) return res.status(404).json({ success: false, error: `Index ${index} 无对应事件` });

    const txnInfo = event.txnInfo;
    const toEmail = overrideEmail || event.emailTo || config.mail.defaultNotifyEmail;

    if (!toEmail) {
      return res.status(400).json({ success: false, error: '未找到可用邮箱，请传入 email 参数' });
    }

    let sdkToken = null;
    let sdkUrl   = null;
    const dynamicLevelName = await levelSettings.getTrLevelName();
    // 2026-08-20：event.workspaceId 反查 DB 凭证并绑定 clientId（recordEvent() 落 fbEventLog 时
    // 已经存了这个字段，见文件顶部）——此前这两个 Sumsub WebSDK 调用完全没走凭证解析，一律用
    // 静态 .env 凭证；解析不出来则让 getService() 按新规则报错。命中时用 boundCred.env 覆盖
    // envName，与 ensureDynamicCredential 预热的 (clientId, env) 保持一致，否则 getService()
    // 会因为 envName 对不上预热的 key 而找不到已经解析出来的凭证。
    // 2026-08-20: resolves and binds a DB credential via event.workspaceId (recordEvent() already
    // stores this field on every fbEventLog entry, see the top of this file) — these two Sumsub
    // WebSDK calls previously never attempted credential resolution at all, always using the static
    // .env credential; when it can't resolve, getService() now errors per the new rule. When it does
    // resolve, envName is overridden with boundCred.env to match the (clientId, env) pair
    // ensureDynamicCredential pre-warmed, otherwise getService() would miss the already-resolved
    // credential because envName didn't match the pre-warmed key.
    const boundCred = event.workspaceId ? await sumsubCredentialService.resolveForWorkspace(event.workspaceId) : null;
    const envName = boundCred ? boundCred.env : (event.env || config.sumsub.defaultEnv);
    const runSumsubCall = async () => {
      if (txnInfo.direction === 'in') {
        // 入金：重新生成 WebSDK token（After Deposit 方式）
        // Inbound: regenerate the WebSDK token (After Deposit method)
        const tokenData = await trService.initInboundWebSDK({ ...txnInfo, levelName: dynamicLevelName }, envName);
        sdkToken = tokenData.token;
        sdkUrl   = trService.resolveSdkUrl(tokenData, 'in');
      } else if (event.applicantId) {
        // 出金：通过 applicantId 重新生成 WebSDK token
        // Outbound: regenerate the WebSDK token via applicantId
        const tokenData = await trService.initWebSDKToken(txnInfo.userId, { ...txnInfo, levelName: dynamicLevelName }, envName);
        sdkToken = tokenData.token;
        sdkUrl   = trService.resolveSdkUrl(tokenData, 'out');
      }
    };
    if (boundCred) {
      await sumsubClient.ensureDynamicCredential(boundCred.clientId, boundCred.env);
      await requestContext.runWithClientId(boundCred.clientId, runSumsubCall);
    } else {
      await runSumsubCall();
    }

    // toName 不传（这条事件没有可信的已登记公司客户名可用），邮件模板统一显示 "Customer"
    // toName is omitted (this event has no trustworthy registered-company-client name available),
    // the email template uniformly shows "Customer"
    await notify.sendTransactionEmail({ toEmail, sdkUrl, txnInfo });

    event.emailSent  = true;
    event.emailTo    = toEmail;
    event.sdkToken   = sdkToken || event.sdkToken;

    res.json({ success: true, emailTo: toEmail, sdkRefreshed: !!sdkToken });
  } catch (e) {
    console.error('[FB] Resend email error:', e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// ── 恢复冻结记录（重启后内存丢失时用） ───────────────────
// Restore freeze record (used when in-memory state is lost after a restart)
// POST /api/fireblocks/freeze/register
// body: { fbTxnId, kytTxnId?, applicantId?, frozenAt? }
router.post('/freeze/register', (req, res) => {
  const { fbTxnId, kytTxnId, applicantId, frozenAt, workspaceId } = req.body;
  if (!fbTxnId) return res.status(400).json({ success: false, error: 'fbTxnId is required' });

  const entry = {
    fbTxnId,
    direction : 'in',
    frozenAt  : frozenAt || new Date().toISOString(),
    frozen    : true,
    workspaceId: workspaceId || null,
    applicantId: applicantId || null,
    kytTxnId  : kytTxnId || null,
  };
  // 'fb:' key 必须始终登记——它是 freeze-store.js 里唯一保证不会被同一 applicantId 下另一笔交易
  // 覆盖的 key，freeze-coordinator-service.js 的 kytTxnId 消歧绑定逻辑依赖它枚举候选记录
  // （见 freeze-store.js 头部注释）。
  // The 'fb:' key must always be registered — it's the one key in freeze-store.js guaranteed never
  // to be overwritten by another transaction under the same applicantId; freeze-coordinator-service.js's
  // kytTxnId disambiguation-binding logic depends on it to enumerate candidates (see the header
  // comment in freeze-store.js).
  const keys = [`fb:${fbTxnId}`];
  freezeStore.set(`fb:${fbTxnId}`, entry);
  if (kytTxnId)   { freezeStore.set(kytTxnId,            entry); keys.push(kytTxnId); }
  if (applicantId) { freezeStore.set(`app:${applicantId}`, entry); keys.push(`app:${applicantId}`); }

  console.log(`[FB] 冻结记录已恢复: fbTxnId=${fbTxnId} keys=[${keys.join(', ')}]`);
  res.json({ success: true, entry, registeredKeys: keys });
});

// ── 手工查询 / 冻结 / 解冻（按 Fireblocks 交易 ID，运营人工介入用） ──
// Manual query / freeze / unfreeze (by Fireblocks transaction ID, for ops manual intervention)
// 与「入金：After Deposit 自动冻结 → TR 批准后自动解冻」的联动逻辑（freeze-coordinator-service.js）
// 相互独立：这里直接按用户输入的 fbTxnId 调用 Fireblocks API，不依赖 freezeStore 中登记的
// trTxnId/applicantId 映射，适用于自动流程未覆盖或需要人工干预的场景（如 TR 被拒绝后人工复核放行）。
// Independent from the "inbound: After-Deposit auto-freeze → auto-unfreeze once TR is approved"
// coordination logic (freeze-coordinator-service.js): this calls the Fireblocks API directly using
// the fbTxnId the user typed in, without relying on the trTxnId/applicantId mapping registered in
// freezeStore — for cases the automatic flow doesn't cover, or that need manual intervention
// (e.g. manually releasing a transaction after its TR case was rejected).

// 手工接口未显式传入 workspaceId 时，按 fbTxnId 反查事件日志中记录的 workspaceId
// （该记录来自当初创建该交易的 webhook payload），找不到则返回 null 交给 fbClient 回退默认凭证。
// When the manual endpoints aren't given an explicit workspaceId, look it up from the event log
// entry recorded for that fbTxnId (captured from the webhook payload that originally created it);
// if not found, return null and let fbClient fall back to the default credentials.
function resolveWorkspaceId(fbTxnId, explicit) {
  if (explicit) return explicit;
  const event = fbEventLog.find((e) => e.txnInfo?.txnId === fbTxnId);
  return event?.workspaceId || null;
}

// GET /api/fireblocks/transaction/:txId — 查询交易详情（含当前状态）
// GET /api/fireblocks/transaction/:txId — query transaction details (including current status)
// 可选 query 参数 workspaceId，用于多 workspace 场景下选择正确的 API Key/私钥
// Optional workspaceId query param, used to select the right API Key/private key in multi-workspace setups
router.get('/transaction/:txId', async (req, res) => {
  try {
    const workspaceId = resolveWorkspaceId(req.params.txId, req.query.workspaceId);
    if (!fbClient.isConfigured(workspaceId)) return res.status(400).json({ success: false, error: 'Fireblocks API 未配置' });
    const data = await fbClient.getTransaction(req.params.txId, workspaceId);
    res.json({ success: true, data });
  } catch (e) {
    console.error('[FB] 查询交易失败:', e?.response?.data || e.message);
    res.status(e?.response?.status || 500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// POST /api/fireblocks/freeze — 手工冻结交易   body: { fbTxnId, workspaceId? }
// POST /api/fireblocks/freeze — manually freeze a transaction   body: { fbTxnId, workspaceId? }
// workspaceId 未传时自动按 fbTxnId 从事件日志反查；仍找不到则回退默认单 workspace 凭证。
// When workspaceId isn't passed, it's auto-resolved from the event log by fbTxnId; if still not
// found, falls back to the default single-workspace credentials.
router.post('/freeze', async (req, res) => {
  try {
    const { fbTxnId } = req.body;
    if (!fbTxnId) return res.status(400).json({ success: false, error: 'fbTxnId is required' });
    const workspaceId = resolveWorkspaceId(fbTxnId, req.body.workspaceId);
    if (!fbClient.isConfigured(workspaceId)) return res.status(400).json({ success: false, error: 'Fireblocks API 未配置' });

    const data     = await fbClient.freezeTransaction(fbTxnId, workspaceId);
    const frozenAt = new Date().toISOString();
    const event = fbEventLog.find((e) => e.txnInfo?.txnId === fbTxnId);
    if (event) Object.assign(event, { frozen: true, frozenAt, unfrozenAt: null, trRejected: false, workspaceId: event.workspaceId || workspaceId });
    await fbTxnPersist.updateFreezeState(fbTxnId, { frozen: true, frozenAt, unfrozenAt: null });

    res.json({ success: true, data, frozenAt, workspaceId });
  } catch (e) {
    console.error('[FB] 手工冻结失败:', e?.response?.data || e.message);
    res.status(e?.response?.status || 500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// POST /api/fireblocks/unfreeze — 手工解冻交易   body: { fbTxnId, workspaceId? }
// POST /api/fireblocks/unfreeze — manually unfreeze a transaction   body: { fbTxnId, workspaceId? }
router.post('/unfreeze', async (req, res) => {
  try {
    const { fbTxnId } = req.body;
    if (!fbTxnId) return res.status(400).json({ success: false, error: 'fbTxnId is required' });
    const workspaceId = resolveWorkspaceId(fbTxnId, req.body.workspaceId);
    if (!fbClient.isConfigured(workspaceId)) return res.status(400).json({ success: false, error: 'Fireblocks API 未配置' });

    const data       = await fbClient.unfreezeTransaction(fbTxnId, workspaceId);
    const unfrozenAt = new Date().toISOString();
    const event = fbEventLog.find((e) => e.txnInfo?.txnId === fbTxnId);
    if (event) Object.assign(event, { frozen: false, unfrozenAt, trRejected: false });
    await fbTxnPersist.updateFreezeState(fbTxnId, { frozen: false, unfrozenAt });
    // 同步更新活跃冻结队列影子表——自动解冻路径（freeze-coordination.service.js 的 approved 分支，
    // 经 freeze-coordinator-service.js 的 syncFbEventLog()）两处都会更新，手工解冻此前只更新了
    // 上面的 fbTxnPersist（完整历史表），漏了这一张，导致手工放行过的交易会残留在"活跃冻结队列"
    // 里（该表主要用于服务重启后重新加载 freezeStore，见 src/index.js 的启动流程）。
    // Also syncs the active-freeze-queue shadow table — the auto-unfreeze path (the approved branch
    // in freeze-coordination.service.js, via syncFbEventLog() in freeze-coordinator-service.js)
    // updates both places; manual unfreeze previously only updated fbTxnPersist above (the full
    // history table) and missed this one, leaving manually-released transactions lingering in the
    // "active freeze queue" (mainly used to reload freezeStore after a service restart, see the
    // startup flow in src/index.js).
    await inboundFreezePersist.markUnfrozen(fbTxnId);

    res.json({ success: true, data, unfrozenAt, workspaceId });
  } catch (e) {
    console.error('[FB] 手工解冻失败:', e?.response?.data || e.message);
    res.status(e?.response?.status || 500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// ── 获取最近事件 ─────────────────────────────────────────
// Get recent events
router.get('/webhook/recent', (req, res) => {
  res.json({ success: true, data: fbEventLog.recent(20) });
});

// ── Workspace 管理（多 workspace 凭证：Workspace ID + API Key + 私钥）───
// Workspace management (multi-workspace credentials: Workspace ID + API Key + private key)

// GET /api/fireblocks/workspaces — 列出已配置的 workspace（apiKey 已脱敏），
// 附带每个 workspace 绑定的 Sumsub 凭证概要（sumsubCredential: null 代表未绑定，走系统默认兜底）
// GET /api/fireblocks/workspaces — list configured workspaces (apiKey masked), each annotated
// with its bound Sumsub credential summary (sumsubCredential: null means unbound, falls back to
// the system default)
router.get('/workspaces', async (req, res) => {
  try {
    const workspaces = workspaceService.list();
    const bindings = await sumsubCredentialService.listWorkspaceBindings();
    const data = workspaces.map(ws => ({ ...ws, sumsubCredential: bindings[ws.id] || null }));
    res.json({ success: true, data });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// PUT /api/fireblocks/workspaces/:workspaceId/sumsub-binding — 绑定/更新该 workspace 使用的 Sumsub 凭证
// PUT /api/fireblocks/workspaces/:workspaceId/sumsub-binding — bind/update the Sumsub credential this workspace uses
// body: { credentialId }；credentialId 必须是已存在且启用中的凭证（校验见 sumsub-credential-service.bindWorkspace）
// body: { credentialId }; credentialId must reference an existing, active credential (validated in sumsub-credential-service.bindWorkspace)
router.put('/workspaces/:workspaceId/sumsub-binding', async (req, res) => {
  try {
    const { credentialId } = req.body;
    if (!credentialId) return res.status(400).json({ success: false, error: 'credentialId is required' });
    const result = await sumsubCredentialService.bindWorkspace(req.params.workspaceId, credentialId);
    res.json({ success: true, data: result });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// POST /api/fireblocks/workspaces — 手动添加/更新一个 workspace 的凭证
// POST /api/fireblocks/workspaces — manually add/update a workspace's credentials
// body: { id, label?, apiKey, secretKeyPem }
// secretKeyPem 为私钥文件的 PEM 文本内容（前端用 FileReader 读取 .key 文件后以字符串传入，不走 multipart 上传）
// secretKeyPem is the private key file's PEM text content (the frontend reads the .key file via
// FileReader and passes it as a string, no multipart upload involved)
//
// 凭证写入成功后自动触发一次该 workspace 的 Vault 地址缓存同步（best-effort，不影响本次添加
// 凭证本身的成功结果）——workspaceService.add() 已经把新凭证同步进了 config.fireblocks.workspaces
// 内存态，此刻 fbClient.isConfigured(id) 立即为 true，可以直接同步，不必等用户再手动去
// "Vault 地址缓存"卡片点一次同步，减少新增 workspace 后的操作步骤。同步失败（如 API Key
// 权限不足）只在响应里附带 vaultSync.error，不影响 workspace 凭证已经添加成功这一事实。
// After the credentials are successfully written, automatically triggers one Vault-address-cache
// sync for this workspace (best-effort, does not affect the success of adding the credential
// itself) — workspaceService.add() has already synced the new credential into
// config.fireblocks.workspaces' in-memory state, so fbClient.isConfigured(id) is immediately true
// and syncing can happen right away, sparing the user a separate manual "sync" click on the Vault
// address cache card afterward. A sync failure (e.g. insufficient API Key permissions) is only
// surfaced via vaultSync.error in the response — it doesn't affect the fact that the workspace
// credential was already added successfully.
// 2026-08-25 新增：写库前先探测一次这组凭证是否真的能通过 Fireblocks 鉴权（用户明确要求）——
// 之前只在事后靠"测试连接"按钮手动发现配置错了，这里改成添加当下就能立刻拦住无效凭证，
// 避免带着一组错误凭证进入 workspaceCache/_services 缓存（见 fireblocks-client.js 的
// invalidateService() 注释里那次实测复现的坏缓存问题——早一步拦截，从源头减少复现概率）。
// 探测失败直接 400，不写库、不触发下面的 Vault/白名单同步。
// 2026-08-25 addition: probes whether this credential pair can actually authenticate against
// Fireblocks before writing to the database (per explicit user request) — previously a
// misconfigured credential was only ever discovered after the fact via the "test connectivity"
// button; this now blocks an invalid pair right at add time, before it ever enters the
// workspaceCache/_services caches (see the header comment on invalidateService() in
// fireblocks-client.js for the stale-cache bug this helps avoid reproducing at the source). A
// failed probe returns 400 outright, without writing to the database or triggering the Vault/
// whitelist syncs below.
router.post('/workspaces', async (req, res) => {
  try {
    const { id, label, apiKey, secretKeyPem, webhookId, networkType } = req.body;

    // 网络类型先于凭证探测校验：缺失/写错直接 400，不去打 Fireblocks（新增全新 workspace 必填，见 workspaceService.add()）
    // The network type is validated before the credential probe: missing/invalid is a 400 straight away without hitting Fireblocks (required for a brand-new workspace, see workspaceService.add())
    if (networkType !== undefined && networkType !== 'mainnet' && networkType !== 'testnet') {
      return res.status(400).json({ success: false, error: "networkType must be 'mainnet' or 'testnet'" });
    }
    if (!networkType && !workspaceService.getCachedCreds(id)) {
      return res.status(400).json({ success: false, error: 'networkType is required for a new workspace (mainnet or testnet)' });
    }

    try {
      await fbClient.testCredentials({ apiKey, privateKey: secretKeyPem });
    } catch (e) {
      return res.status(400).json({
        success: false,
        error: `配置参数有问题，请检查后重新配置（Fireblocks 鉴权失败: ${e?.response?.data?.message || e?.response?.data || e.message}）`,
      });
    }

    // 记下这个 id 之前用的 apiKey（若存在）——增/删都可能改变某个 id 对应的 apiKey，两个都要
    // 从 _services 缓存里清掉，见 invalidateService() 注释
    // Records the apiKey this id previously used (if any) — add/remove can both change which apiKey
    // an id maps to, both need clearing from the _services cache, see invalidateService()'s comment
    const previousApiKey = workspaceService.getCachedCreds(id)?.apiKey;
    const entry = await workspaceService.add({ id, label, apiKey, secretKeyPem, webhookId, networkType });
    if (previousApiKey && previousApiKey !== apiKey) fbClient.invalidateService(previousApiKey);
    fbClient.invalidateService(apiKey);

    // 这个网络类型的资产公共表若还是空的 / 从未刷新过，趁新 workspace 刚加进来后台载入一次（不阻塞响应，失败只打日志）
    // If this network type's asset public table is still empty / never refreshed, load it once in the background now that a new workspace is in (doesn't block the response, failures only log)
    assetCodeService.syncIfNeeded({ force: true }).catch(() => {});

    let vaultSync = null;
    try {
      vaultSync = await vaultAddressService.syncAddresses(id);
    } catch (e) {
      vaultSync = { success: false, error: e?.response?.data || e.message };
    }

    // 同样 best-effort 触发一次白名单地址缓存同步（与上面 Vault 同步同一个道理：凭证刚写入
    // config.fireblocks.workspaces 内存态就已经生效，不用等用户再去"📇 白名单地址缓存"卡片
    // 手动点一次同步），失败只在响应里附带 whitelistSync.error，不影响凭证已添加成功这一事实
    // Also best-effort triggers a whitelist address cache sync (same rationale as the Vault sync
    // above — the credential is already live in config.fireblocks.workspaces' in-memory state the
    // moment it's written, no need to make the user separately click "sync" on the "Whitelist
    // Address Cache" card afterward); a failure is only surfaced via whitelistSync.error in the
    // response, it doesn't affect the fact that the credential was already added successfully
    let whitelistSync = null;
    try {
      whitelistSync = await whitelistAddressService.syncAddresses(id);
    } catch (e) {
      whitelistSync = { success: false, error: e?.response?.data || e.message };
    }

    res.json({ success: true, data: entry, vaultSync, whitelistSync });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// GET /api/fireblocks/asset-catalog/status — Fireblocks 资产/链公共对照表（主网、测试网各一套）的现状：内存里的资产/链数量、
// 每个网络类型最近一次整份刷新的时间和结果，以及本进程累计向 Fireblocks 发起的 API 请求次数（核对"查询次数"用）。
// GET /api/fireblocks/asset-catalog/status — the state of the Fireblocks asset/chain public lookup tables (one set each
// for mainnet and testnet): asset/chain counts in memory, when each network type was last fully refreshed and the
// outcome, and the cumulative number of Fireblocks API requests made by this process (for checking "number of queries").
router.get('/asset-catalog/status', async (req, res) => {
  try {
    res.json({ success: true, data: await assetCodeService.getStatus() });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// POST /api/fireblocks/asset-catalog/refresh — 立刻整份刷新某个网络类型的公共表（平时每周自动一次，这个只用于运营临时
// 核对/修复，比如 Fireblocks 刚改了某个资产的符号）。body: { networkType: 'mainnet' | 'testnet' }
// POST /api/fireblocks/asset-catalog/refresh — immediately fully refreshes one network type's public tables (normally
// done automatically once a week; this is only for ad-hoc operator checks/repairs, e.g. Fireblocks just renamed an
// asset's symbol). body: { networkType: 'mainnet' | 'testnet' }
router.post('/asset-catalog/refresh', async (req, res) => {
  const { networkType } = req.body || {};
  if (networkType !== 'mainnet' && networkType !== 'testnet') {
    return res.status(400).json({ success: false, error: "networkType must be 'mainnet' or 'testnet'" });
  }
  const result = await assetCodeService.refreshNetwork(networkType, 'manual');
  res.json({ success: result.ok === true, data: result });
});

// POST /api/fireblocks/workspaces/:id/test-connectivity — 测试该 workspace 已保存的 API Key + 私钥
// 是否有效（轻量只读调用 GET /v1/vault/accounts_paged?limit=1，不做任何数据同步/写库）
// POST /api/fireblocks/workspaces/:id/test-connectivity — tests whether this workspace's saved API
// Key + private key are valid (a lightweight read-only GET /v1/vault/accounts_paged?limit=1 call,
// no data sync/persistence)
// 200 + { success:true, data:{ ok:true/false, ... } } 无论鉴权成功或失败都是——这是一次测试的
// 正常结果，不是服务端错误；只有请求本身处理失败（如路由异常）才返回 5xx。
// Always 200 + { success:true, data:{ ok:true/false, ... } } whether auth succeeds or fails — that's
// a normal test outcome, not a server error; only an unexpected failure to process the request
// itself (e.g. a routing exception) returns 5xx.
// '(default)' 是前端展示默认/单 workspace 凭证的合成 id，resolveCreds() 本身也能兜底处理它
// （查不到就回退默认凭证），这里提前转成 undefined 只是为了避免打印一条无意义的 warning 日志
// '(default)' is the synthetic id the frontend uses to display the default/single-workspace
// credentials; resolveCreds() itself already falls back correctly on a miss — converting it to
// undefined here just avoids an unnecessary warning log
router.post('/workspaces/:id/test-connectivity', async (req, res) => {
  try {
    const workspaceId = req.params.id === '(default)' ? undefined : req.params.id;
    const result = await fbClient.testConnectivity(workspaceId);
    res.json({ success: true, data: { ok: true, ...result } });
  } catch (e) {
    res.json({ success: true, data: { ok: false, status: e?.response?.status, error: e?.response?.data || e.message } });
  }
});

// PATCH /api/fireblocks/workspaces/:id — 改 label，和/或补录 webhookId，不动 apiKey/私钥
// PATCH /api/fireblocks/workspaces/:id — updates label and/or backfills webhookId, apiKey/private key untouched
// body: { label?, webhookId?, networkType? }
// networkType（'mainnet' / 'testnet'）可单独传，不必带 label：用于运营在 Workspace 管理里切换网络类型（决定它读写哪张
// Fireblocks 资产公共表）。label / webhookId 的既有语义不变（传了 label 才走 updateLabel）。
// networkType ('mainnet' / 'testnet') may be sent alone without a label: used by operators to switch the network type
// in Workspace management (which decides the Fireblocks asset public table it reads/writes). The existing
// label / webhookId semantics are unchanged (updateLabel only runs when a label is sent).
router.patch('/workspaces/:id', async (req, res) => {
  try {
    const { label, webhookId, networkType } = req.body;
    let entry = null;
    if (label !== undefined || webhookId !== undefined || networkType === undefined) {
      entry = await workspaceService.updateLabel(req.params.id, label, webhookId);
    }
    if (networkType !== undefined) {
      entry = { ...(entry || {}), ...(await workspaceService.updateNetworkType(req.params.id, networkType)) };
      assetCodeService.syncIfNeeded({ force: true }).catch(() => {});
    }
    res.json({ success: true, data: entry });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// DELETE /api/fireblocks/workspaces/:id — 删除一个 workspace 的凭证（不含默认/单 workspace 凭证），
// 并级联清理这个 workspace 名下的全部数据（用户已确认接受这个联动语义，2026-08-08）：
//   1. Vault 地址缓存 / 白名单地址缓存 —— 这两份缓存只是"实时查询未命中时的兜底数据"，凭证没了
//      就再也无法刷新，直接删除（vaultAddressService.deleteByWorkspace / whitelistAddressService.deleteByWorkspace）
//   2. 本公司客户与这个 workspace 的绑定关系 —— 清空 fireblocks_workspace_id，客户本身不删除，
//      只是失去 workspace 归属，需要运营后续手动重新绑定（companyClientPersist.unbindWorkspace()）
//   3. 这些客户名下的 Vault/Payment 绑定 —— 和上一步在同一个函数、同一个事务里一并删除（vault
//      account id 是该 workspace 专属的，脱离凭证就再也无法解析，重新绑定 workspace 后也必须
//      重新走一遍"🔗 Vault/Payment 绑定"步骤，见 unbindWorkspace() 的详细注释）
//   4. Sumsub 凭证绑定（fireblocks_workspace_sumsub_bindings）—— 解除，避免以后复用同一个
//      workspaceId 时意外继承一条指向已删除凭证的旧绑定
// 第1步之后的 4 项都是 best-effort：任意一项失败只记日志、通过响应体的 warnings 字段告知调用方，
// 不影响凭证本身已经删除这个核心结果（凭证文件系统操作和数据库操作不在同一个事务里，没法做到
// "要么全部成功要么全部回滚"）。
// DELETE /api/fireblocks/workspaces/:id — deletes a workspace's credentials (excludes the
// default/single-workspace credentials), and cascades cleanup across everything under that
// workspace (user confirmed this cascading semantics, 2026-08-08):
//   1. Vault address cache / whitelist address cache — these are purely "fallback data for when
//      the live query misses"; once the credentials are gone they can never be refreshed again, so
//      they're deleted outright (vaultAddressService.deleteByWorkspace /
//      whitelistAddressService.deleteByWorkspace)
//   2. Company clients' binding to this workspace — clears fireblocks_workspace_id; the clients
//      themselves are not deleted, they just lose their workspace association and need an operator
//      to manually rebind them afterward (companyClientPersist.unbindWorkspace())
//   3. Those same clients' Vault/Payment bindings — deleted together with step 2, in the same
//      function/transaction (the vault account ids are specific to this workspace and can never be
//      resolved once its credentials are gone; rebinding to a different workspace still requires
//      redoing the "🔗 Vault/Payment Binding" step from scratch — see unbindWorkspace()'s detailed
//      comment)
//   4. Sumsub credential binding (fireblocks_workspace_sumsub_bindings) — removed, so reusing the
//      same workspaceId later doesn't unexpectedly inherit a stale binding pointing at deleted
//      credentials
// All 4 steps after step 1 are best-effort: any single failure is only logged and surfaced via the
// response body's warnings field — it doesn't affect the core fact that the credentials themselves
// were already deleted (the credential filesystem operation and the database operations aren't in
// one shared transaction, so "all succeed or all roll back" isn't achievable end-to-end).
router.delete('/workspaces/:id', async (req, res) => {
  const { id } = req.params;
  try {
    // 删除前先记下这个 id 当前用的 apiKey，删除成功后拿它清 fireblocks-client.js 的 _services
    // 缓存——否则同一个 apiKey 之后被重新配置（哪怕换了正确的私钥）也会命中这个旧实例，
    // 见 invalidateService() 注释里那次实测复现的问题
    // Records the apiKey this id currently uses before deleting, to clear
    // fireblocks-client.js's _services cache for it after a successful delete — otherwise
    // reconfiguring the same apiKey later (even with the correct private key) would still hit this
    // stale instance, see the header comment on invalidateService() for the reproduced case
    const removedApiKey = workspaceService.getCachedCreds(id)?.apiKey;
    const result = await workspaceService.remove(id);
    if (removedApiKey) fbClient.invalidateService(removedApiKey);

    const warnings = [];
    let deletedVaultAddresses = 0;
    let deletedWhitelistAddresses = 0;
    let unboundClientIds = [];

    try {
      deletedVaultAddresses = await vaultAddressService.deleteByWorkspace(id);
    } catch (e) {
      warnings.push(`Vault 地址缓存清理失败: ${e.message}`);
    }
    try {
      deletedWhitelistAddresses = await whitelistAddressService.deleteByWorkspace(id);
    } catch (e) {
      warnings.push(`白名单地址缓存清理失败: ${e.message}`);
    }
    try {
      unboundClientIds = await companyClientPersist.unbindWorkspace(id);
    } catch (e) {
      warnings.push(`本公司客户解绑失败: ${e.message}`);
    }
    try {
      await sumsubCredentialService.unbindWorkspace(id);
    } catch (e) {
      warnings.push(`Sumsub 凭证绑定解除失败: ${e.message}`);
    }

    res.json({
      success: true,
      data: result,
      cleanup: { deletedVaultAddresses, deletedWhitelistAddresses, unboundClientIds },
      warnings: warnings.length ? warnings : undefined,
    });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// GET /api/fireblocks/workspaces/alerts — 最近收到的、workspaceId 未登记凭证的 webhook/mock 事件
// GET /api/fireblocks/workspaces/alerts — recent webhook/mock events carrying an unregistered workspaceId
router.get('/workspaces/alerts', (req, res) => {
  res.json({ success: true, data: wsAlertLog.recent(20) });
});

// GET /api/fireblocks/vault-asset-events — 最近处理过的 vault_account.asset.added webhook 事件
// （含自动绑定结果），action='skipped' + reason='multiple_clients_for_workspace' 的条目需要
// 运营去"🔗 Vault/Payment 绑定"面板手动判断归属（见 company-client-service.js 的
// handleVaultAssetAddedWebhook() 头部注释）
// GET /api/fireblocks/vault-asset-events — recently processed vault_account.asset.added webhook
// events (including the auto-bind outcome); entries with action='skipped' +
// reason='multiple_clients_for_workspace' need an operator to manually decide ownership in the
// "Vault/Payment Binding" panel (see the header comment on handleVaultAssetAddedWebhook() in
// company-client-service.js)
router.get('/vault-asset-events', (req, res) => {
  res.json({ success: true, data: vaultAssetLog.recent(50) });
});

// GET /api/fireblocks/whitelist-wallet-events — 最近处理过的 internal_wallet.asset.added /
// external_wallet.asset.added webhook 事件（含自动关联结果），action='skipped' +
// reason='multiple_clients_for_workspace' 的条目需要运营去"📋 已录入的对手方"列表手动关联
// 本公司客户（见 fireblocks-whitelist-address-service.js 的 handleWalletAssetAddedWebhook()
// 头部注释）
// GET /api/fireblocks/whitelist-wallet-events — recently processed internal_wallet.asset.added /
// external_wallet.asset.added webhook events (including the auto-link outcome); entries with
// action='skipped' + reason='multiple_clients_for_workspace' need an operator to manually link a
// company client in the "Entered Counterparties" list (see the header comment on
// handleWalletAssetAddedWebhook() in fireblocks-whitelist-address-service.js)
router.get('/whitelist-wallet-events', (req, res) => {
  res.json({ success: true, data: whitelistWalletAssetLog.recent(50) });
});

// ── 交易记录查询（数据库持久化，跨重启）───────────────────
// Transaction record query (database-persisted, survives restarts)

// GET /api/fireblocks/transactions — 查询持久化的 Fireblocks 交易记录（出金/入金/TR状态/冻结状态）
// GET /api/fireblocks/transactions — query persisted Fireblocks transaction records (direction/TR status/freeze state)
// query: direction? frozen?('true'|'false') env? workspaceId? q?(txnId/钱包/邮箱模糊匹配) limit? offset?
// query: direction? frozen?('true'|'false') env? workspaceId? q?(fuzzy match on txnId/wallet/email) limit? offset?
router.get('/transactions', async (req, res) => {
  if (!dbClient.isConfigured()) {
    return res.json({ success: true, configured: false, data: [] });
  }
  try {
    const { direction, frozen, env, workspaceId, q, limit, offset } = req.query;
    const filter = { direction, frozen, env, workspaceId, q };
    const [data, total] = await Promise.all([
      fbTxnPersist.list({ ...filter, limit, offset }),
      fbTxnPersist.count(filter),
    ]);
    res.json({ success: true, configured: true, data, total });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── 本方 Vault 地址缓存（钱包归属权判断依据）──────────────
// Our own Vault address cache (basis for wallet-ownership determination)

// POST /api/fireblocks/vault-addresses/sync — 枚举指定 workspace 的所有 Vault 账户+资产地址并写入缓存
// POST /api/fireblocks/vault-addresses/sync — enumerate all Vault accounts+asset addresses for the given workspace and write them to the cache
// body: { workspaceId? }（缺省用默认单 workspace 凭证）/ body: { workspaceId? } (defaults to the single-workspace credentials when omitted)
router.post('/vault-addresses/sync', async (req, res) => {
  try {
    const result = await vaultAddressService.syncAddresses(req.body.workspaceId || undefined);
    res.json(result);
  } catch (e) {
    console.error('[FB] Vault 地址同步失败:', e?.response?.data || e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// GET /api/fireblocks/vault-addresses — 列出已缓存的地址（可选 ?workspaceId= 过滤），分页返回
// GET /api/fireblocks/vault-addresses — list cached addresses (optional ?workspaceId= filter), paginated
// query: workspaceId? page?（默认1）pageSize?（默认20，管理面板列表分页；传更大的值可一次性
// 取完某个 workspace 的全部地址，供"从缓存选择绑定客户 Payment"的选择器使用，不强制分页）
// query: workspaceId? page? (default 1) pageSize? (default 20, for the admin panel's list
// pagination; pass a larger value to fetch a whole workspace's addresses in one call, for the
// "bind client payment from cache" picker, without being forced through pagination)
router.get('/vault-addresses', async (req, res) => {
  const { workspaceId, page, pageSize } = req.query;
  const result = await vaultAddressService.list({ workspaceId: workspaceId || undefined, page, pageSize });
  res.json({ success: true, data: result.items, total: result.total, page: result.page, pageSize: result.pageSize });
});

// POST /api/fireblocks/vault-addresses/:id/unbind — 清除一条缓存地址的「归属本公司客户」标记
// （bound_external_user_id 置空），供「从缓存选择绑定客户 Payment」列表的「解绑」按钮使用。
// POST /api/fireblocks/vault-addresses/:id/unbind — clears a cached address's "owned by company
// client" flag (sets bound_external_user_id back to null), used by the "解绑" button on the "bind
// client payment from cache" picker list.
// 只清除本地缓存的归属标记，不触碰 travel_rule_company_client_vaults 的支付方式绑定记录本身
// （那是另一张表/另一个删除入口，见 DELETE /api/company-clients/:id/vaults/:vaultId），也不调用
// Sumsub——这里只是让这条缓存地址在选择器里恢复"未绑定"，可以重新被绑定给别的客户或本客户。
// Only clears the local cache's ownership flag; does not touch the payment-method binding row in
// travel_rule_company_client_vaults itself (that's a separate table/separate delete entry point,
// see DELETE /api/company-clients/:id/vaults/:vaultId), and does not call Sumsub — this purely lets
// the cached address show as "unbound" again in the picker, free to be bound to another client (or
// re-bound to the same one).
router.post('/vault-addresses/:id/unbind', async (req, res) => {
  try {
    const result = await vaultAddressService.setOwner(req.params.id, null);
    if (!result) return res.status(404).json({ success: false, error: '地址不存在或数据库未配置' });
    res.json({ success: true, data: result });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── 白名单地址缓存（External/Internal Wallet 地址解析依据，与上方 Vault 地址缓存互补）──────
// Whitelist address cache (basis for resolving External/Internal Wallet addresses; complements the Vault address cache above)

// POST /api/fireblocks/whitelist-addresses/sync — 枚举指定 workspace 的所有白名单钱包(External+Internal)+资产地址并写入缓存
// POST /api/fireblocks/whitelist-addresses/sync — enumerate all whitelisted wallets (External+Internal) + asset addresses for the given workspace and write them to the cache
router.post('/whitelist-addresses/sync', async (req, res) => {
  try {
    const result = await whitelistAddressService.syncAddresses(req.body.workspaceId || undefined);
    res.json(result);
  } catch (e) {
    console.error('[FB] Whitelist 地址同步失败:', e?.response?.data || e.message);
    res.status(500).json({ success: false, error: e?.response?.data || e.message });
  }
});

// GET /api/fireblocks/whitelist-addresses — 列出已缓存的白名单地址，分页返回
// GET /api/fireblocks/whitelist-addresses — list cached whitelist addresses, paginated
// query: workspaceId?（'__default__' 代表默认单 Workspace 凭证）page?（默认1）pageSize?（默认10）
// query: workspaceId? ('__default__' means the default single-workspace credentials) page? (default 1) pageSize? (default 10)
router.get('/whitelist-addresses', async (req, res) => {
  const { workspaceId, page, pageSize } = req.query;
  const result = await whitelistAddressService.list({ workspaceId: workspaceId || undefined, page, pageSize });
  res.json({ success: true, data: result.items, total: result.total, page: result.page, pageSize: result.pageSize });
});

// ── 入金预检队列（对手方 VASP 主动发起的 Incoming Transfer Request）─────
// Inbound precheck queue (counterparty-VASP-initiated Incoming Transfer Request)

// GET /api/fireblocks/incoming-requests — 查询预检队列（可选 ?ownershipStatus= & ?trStatus= & ?workspaceId= & ?env= & ?q= & ?offset= 过滤）
// GET /api/fireblocks/incoming-requests — query the precheck queue (optional ?ownershipStatus= & ?trStatus= & ?workspaceId= & ?env= & ?q= & ?offset= filters)
router.get('/incoming-requests', async (req, res) => {
  if (!dbClient.isConfigured()) return res.json({ success: true, configured: false, data: [], total: 0 });
  const { ownershipStatus, trStatus, workspaceId, env, q, limit, offset } = req.query;
  const filter = { ownershipStatus, trStatus, workspaceId, env, q };
  const [data, total] = await Promise.all([
    incomingReqPersist.list({ ...filter, limit, offset }),
    incomingReqPersist.count(filter),
  ]);
  res.json({ success: true, configured: true, data, total });
});

// 2026-09-23 已移除：POST /api/fireblocks/incoming-requests/:kytTxnId/ownership
//   （F-19 对手方预检的人工归属权确认）。该流程已整体停用，前端面板本就是只读的、从未调用过
//   这个接口。下方 GET /incoming-requests 列表保留，仅作历史数据的只读审计视图。
// Removed 2026-09-23: POST /api/fireblocks/incoming-requests/:kytTxnId/ownership (manual wallet-
//   ownership confirmation for F-19 prechecks). That flow is retired, and the frontend panel was
//   always read-only and never called this endpoint. The GET /incoming-requests listing above is
//   kept as a read-only audit view over the historical rows.

// ════════════════════════════════════════════════════════
// 已移除：POST /test/outbound、POST /test/inbound（2026-08-19 安全整改）
// Removed: POST /test/outbound, POST /test/inbound (security cleanup, 2026-08-19)
// ════════════════════════════════════════════════════════
// 这两个端点名为"模拟测试"，但调用的是与真实 webhook 完全相同的 handleTransactionCreated()，
// 且 mockData 的每个字段都直接取自 req.body，因此产生的全部是真实副作用：
//   • 用真实凭证在 Sumsub 创建 Travel Rule 记录（workspace 绑定 production 凭证时即写入生产账号）
//   • 调用真实的 Fireblocks 冻结 API——且交易 ID 来自 req.body.txnId，
//     意味着调用方可以指定任意一笔真实客户交易将其冻结
//   • 向 req.body.email 指定的任意地址发送含 Sumsub WebSDK 链接的邮件
// PRD 风险表长期把"生产环境禁止测试接口"列为缓解措施，但代码中从未实现该判断，仅靠登录墙保护。
//
// 移除时已确认无任何存活调用方：前端 travel-rule-console.html 上的两个按钮调用的
// sendMockTxn() 在整个仓库中从未被定义（点击即 ReferenceError），已一并删除；
// 唯一的真实调用方 scripts/test-mock-tr.js（npm run test:mock 系列）也已随本次整改删除。
//
// 如需在不依赖真实 Fireblocks 交易的情况下验证流程，请改用：
//   • Fireblocks 侧重发 webhook（保留完整签名校验路径，最接近真实）
//   • POST /api/tr/direct-submit（手动出金直接提交）
//   • POST /api/tr/txns/inbound（手动入金检查 Step B）
// 这三条路径都不会绕过签名校验，也不接受调用方指定任意 Fireblocks 交易 ID。
//
// These two endpoints were named "mock tests" but invoked the exact same
// handleTransactionCreated() as the real webhook, with every mockData field taken straight from
// req.body — so all of their side effects were real:
//   • created Travel Rule records in Sumsub with real credentials (writing to the production
//     account whenever the workspace was bound to a production credential)
//   • called the real Fireblocks freeze API — with the transaction ID coming from req.body.txnId,
//     meaning a caller could name any real customer transaction and freeze it
//   • emailed a Sumsub WebSDK link to any address given in req.body.email
// The PRD risk table long listed "disable test endpoints in production" as a mitigation, but that
// check was never implemented in code; only the login wall stood in front of them.
//
// No live callers existed at removal time: the two buttons in travel-rule-console.html called
// sendMockTxn(), which was never defined anywhere in the repository (clicking threw a
// ReferenceError) and has been removed too; the one real caller, scripts/test-mock-tr.js
// (the npm run test:mock family), was removed in the same change.
//
// To exercise the flow without a real Fireblocks transaction, use instead:
//   • a webhook redelivery from the Fireblocks side (keeps the full signature-verification path —
//     closest to production reality)
//   • POST /api/tr/direct-submit (manual outbound direct submission)
//   • POST /api/tr/txns/inbound (manual inbound check, Step B)
// None of these bypass signature verification, and none accept a caller-supplied Fireblocks
// transaction ID.

module.exports = router;
