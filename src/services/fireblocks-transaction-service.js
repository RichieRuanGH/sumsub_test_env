'use strict';
/**
 * Fireblocks 交易信息提取 + 核心业务编排（出金分支1/2、入金 After Deposit + 冻结 + 通知）。
 * Fireblocks transaction info extraction + core business orchestration (outbound Branch 1/2, inbound After Deposit + freeze + notification).
 *
 * 纯业务逻辑，不依赖 Express/req/res —— 可被 Webhook 路由、模拟测试路由，
 * Pure business logic, no dependency on Express/req/res — can be called directly by Webhook routes, mock test routes,
 * 或未来任何其他触发源（CLI、消息队列消费者等）直接调用。
 * or any future trigger source (CLI, message queue consumers, etc.).
 */
const config          = require('../config');
const fbClient        = require('./fireblocks-client');
const vaultAddressService     = require('./fireblocks-vault-address-service');
const whitelistAddressService = require('./fireblocks-whitelist-address-service');
const applicantService = require('./applicant-service');
const trService        = require('./travel-rule-service');
const notify            = require('./notification-service');
const freezeStore      = require('./freeze-store');
const trHashSync       = require('./tr-hash-sync-service');
const counterpartyCapture        = require('./counterparty-profile-capture-service');
const companyOutboundService     = require('./company-outbound-service');
const companyClientPersist       = require('./company-client-persistence-service');
const counterpartyDirectory      = require('./counterparty-directory-service');
const counterpartyConfirm   = require('./counterparty-confirm-service');
const inboundWhitelist     = require('./inbound-whitelist-service');
const inboundFreezePersist       = require('./inbound-freeze-persistence-service');
const levelSettings              = require('./level-settings-service');
const trApplicationNotify        = require('./tr-application-notify-service');
const assetCodeService = require('./asset-code-service');

/**
 * 解析 source/destination 其中一端(entity)的原始链上地址,当 webhook payload 未直接带
 * sourceAddress/destinationAddress 时使用(常见于跨 Workspace 转账,或转给已加入白名单的
 * External/Internal Wallet 而非直接填写地址的场景——此时 entity 只有
 * { type, id, name, subType },没有原始地址)。
 *
 * 解析顺序（2026-08-08 调整为中间表优先，之前是实时 API 优先——中间表查询是纯本地数据库读取，
 * 不发外部请求，比每次都打一次 Fireblocks API 更快、也不受 Fireblocks 接口限流/网络抖动影响；
 * 只有中间表未命中（比如这个 vault/白名单地址是上次"同步"之后才新增的，缓存还没来得及更新）
 * 才回退到实时 API 兜底，保证新数据依然能解析出来，不会因为顺序调整就漏判）：
 *   1. 查本地"中间表"缓存，按 entity 类型分派（VAULT_ACCOUNT → fireblocks_vault_addresses，
 *      EXTERNAL_WALLET/INTERNAL_WALLET → fireblocks_whitelisted_addresses，需提前手动"同步"过）
 *   2. 中间表未命中 → 实时调用 Fireblocks API 按类型查询(VAULT_ACCOUNT → getVaultAddress,
 *      EXTERNAL_WALLET → getExternalWalletAsset, INTERNAL_WALLET → getInternalWalletAsset)，
 *      不再对所有类型都套用"vault 账户"接口——这是更早之前修复过的问题：EXTERNAL_WALLET/
 *      INTERNAL_WALLET 的 id 根本不是合法的 vault account id，套用 vault 接口只会 404
 * 两步都未命中则返回 null,调用方会再退到 walletId 字段、最终整体判定为地址缺失。
 *
 * Resolves the raw on-chain address for one side (entity) of source/destination, used when the
 * webhook payload doesn't directly carry sourceAddress/destinationAddress (common for
 * cross-workspace transfers, or transfers to a whitelisted External/Internal Wallet selected by
 * name rather than a directly-entered address — in which case entity only has
 * { type, id, name, subType }, no raw address).
 *
 * Resolution order (switched to cache-first on 2026-08-08, previously live-API-first — the
 * intermediate-table lookup is a pure local database read with no outbound request, faster than
 * hitting the Fireblocks API every time and immune to Fireblocks-side rate limiting/network
 * jitter; only on a cache miss — e.g. a vault/whitelist address added after the last manual "sync"
 * hasn't reached the cache yet — does it fall back to the live API, so newly-added data still
 * resolves correctly and nothing gets missed just because the order changed):
 *   1. Query the local "intermediate table" cache, dispatched by entity type (VAULT_ACCOUNT →
 *      fireblocks_vault_addresses, EXTERNAL_WALLET/INTERNAL_WALLET →
 *      fireblocks_whitelisted_addresses, which must have been synced beforehand via the manual
 *      "sync" action)
 *   2. Cache miss → live Fireblocks API call dispatched by type (VAULT_ACCOUNT → getVaultAddress,
 *      EXTERNAL_WALLET → getExternalWalletAsset, INTERNAL_WALLET → getInternalWalletAsset) —
 *      never applies the "vault account" endpoint to every type — a bug fixed earlier: an
 *      EXTERNAL_WALLET/INTERNAL_WALLET id is simply not a valid vault account id, so applying the
 *      vault endpoint to it just 404s
 * Returns null if neither step hits; the caller then falls back further to the walletId field, and
 * ultimately treats the address as missing overall.
 *
 * @param {object} entity - data.source 或 data.destination / data.source or data.destination
 * @param {string} assetId - data.assetId
 * @param {string} workspaceId
 * @param {string} label - 仅用于日志区分"发送方"/"接收方" / only used in logs to distinguish sender/recipient
 */
async function resolveAddress(entity, assetId, workspaceId, label) {
  const type = entity?.type || '';
  const id   = entity?.id;
  if (!id || !assetId) return null;

  // 实时接口查询：按类型分派。Vault 账户 / 白名单钱包每个 (账户或钱包, 资产) 只有一个当前地址，
  // 该接口返回的就是 Fireblocks 此刻的权威值。
  // Live API lookup, dispatched by type. A Vault account / whitelisted wallet has exactly one
  // current address per (account or wallet, asset), so that endpoint returns Fireblocks's
  // authoritative value right now.
  const liveLookup = async () => {
    if (!fbClient.isConfigured(workspaceId)) return { status: 'unconfigured' };
    try {
      let address = null;
      if (type === 'VAULT_ACCOUNT')        address = await fbClient.getVaultAddress(id, assetId, workspaceId);
      else if (type === 'EXTERNAL_WALLET') address = await fbClient.getExternalWalletAsset(id, assetId, workspaceId);
      else if (type === 'INTERNAL_WALLET') address = await fbClient.getInternalWalletAsset(id, assetId, workspaceId);
      return { status: address ? 'ok' : 'empty', address };
    } catch (e) {
      console.warn(`[FB] ${label}钱包实时查询失败 (type=${type} id=${id} asset=${assetId}):`, e?.response?.data || e.message);
      return { status: 'error' };
    }
  };

  // 中间表优先：本地数据库读取，不发外部请求
  // Intermediate-table first: a local database read, no outbound request
  let cachedAddress = null;
  if (type === 'VAULT_ACCOUNT') {
    cachedAddress = (await vaultAddressService.resolveVaultAddress({ workspaceId, vaultAccountId: id, assetId }))?.address || null;
  } else if (type === 'EXTERNAL_WALLET' || type === 'INTERNAL_WALLET') {
    cachedAddress = (await whitelistAddressService.resolveWallet({ workspaceId, walletType: type, walletId: id, assetId }))?.address || null;
  }

  if (cachedAddress) {
    // 缓存命中后仍然调一次实时接口核对：缓存只在手动同步 / asset.added 时更新，白名单钱包删除资产
    // 再换新地址时缓存可能是旧的（2026-10-12 实测）。不一致时以实时值为准；实时接口不可用 / 无凭证
    // 时退回缓存值，不阻断流程。
    // After a cache hit, still confirm against the live API once: the cache is only refreshed by a
    // manual sync / asset.added, so it can be stale after a whitelisted wallet's asset is deleted and
    // re-added under a new address (observed 2026-10-12). On a mismatch the live value wins; if the
    // live API is unavailable / has no credentials, falls back to the cached value without blocking
    // the flow.
    const live = await liveLookup();
    if (live.status === 'ok' && live.address !== cachedAddress) {
      console.warn(`[FB] ⚠️ ${label}钱包缓存与实时查询不一致，以实时值为准: ${type}=${id} asset=${assetId} 缓存=${cachedAddress} 实时=${live.address}（缓存可能已过期，请同步）`);
      return live.address;
    }
    if (live.status === 'ok') {
      console.log(`[FB] ${label}钱包中间表命中且实时核对一致: ${type}=${id} → ${cachedAddress}`);
    } else {
      console.warn(`[FB] ${label}钱包中间表命中但未能实时核对 (${live.status})，使用缓存值: ${type}=${id} → ${cachedAddress}`);
    }
    return cachedAddress;
  }

  // 中间表未命中才回退实时 API（新增的、还没同步过的 vault/白名单地址走这里兜底）
  // Only falls back to the live API on a cache miss (catches newly-added vault/whitelist
  // addresses that haven't been synced yet)
  const live = await liveLookup();
  if (live.status === 'ok') {
    console.log(`[FB] ${label}钱包实时查询命中: type=${type} id=${id} → ${live.address}`);
    return live.address;
  }
  if (live.status === 'unconfigured') {
    console.warn(`[FB] Workspace(${workspaceId || 'default'}) 未配置 Fireblocks API 凭证，${label}钱包中间表也未命中`);
  }
  return null;
}

// ════════════════════════════════════════════════════════
// 从 Fireblocks webhook data 对象提取标准化交易信息
// Extracts standardized transaction info from the Fireblocks webhook data object
//
// resourceId 优先作为 txnId（新 Fireblocks webhook 格式顶层字段）
// resourceId is preferred as txnId (a top-level field in the new Fireblocks webhook format)
// 钱包地址解析优先级：
// Wallet address resolution priority:
//   1. data.sourceAddress / data.destinationAddress（webhook 直接带原始地址，直接命中）
//   1. data.sourceAddress / data.destinationAddress (the webhook directly carries the raw address — a direct hit)
//   2. 若空 → resolveAddress()：按 source/destination.type 分派实时 API 查询，未命中再查本地中间表
//   2. If empty → resolveAddress(): dispatches a live API query by source/destination.type, falling back to the local intermediate table on a miss
// ════════════════════════════════════════════════════════
async function extractTxnInfo(data, resourceId = null, workspaceId = null) {
  const txnId    = resourceId || data.id;
  // Fireblocks 交易 webhook 必带 assetId（如 USDT_ERC20）。缺失说明 payload 异常，必须显式报错，
  // 不能再默认成某个特定币种（此前回落成 'ETH'，会把任意缺字段的交易静默当成 ETH 提交给 Sumsub）。
  // 抛出的错误由 fireblocks-routes.js 的 dispatch catch 记入 webhook 事件表（markError）并打日志。
  // A Fireblocks transaction webhook always carries assetId (e.g. USDT_ERC20). A missing one means a
  // malformed payload and must fail loudly instead of defaulting to any specific currency (it used
  // to fall back to 'ETH', silently submitting any field-less transaction to Sumsub as ETH). The
  // error is caught by the dispatch catch in fireblocks-routes.js, recorded via markError and logged.
  if (!data.assetId) {
    throw new Error(`Fireblocks 交易 webhook 缺少 assetId，无法确定币种 (txnId=${txnId || '?'})`);
  }
  // 公共对照表（按该 workspace 的网络类型 mainnet/testnet 选表）里没有这个 assetId 时，才单独查一次 Fireblocks
  // （资产 1 次 + 所在链 1 次，查到写入表）；表里已有则不发任何请求。失败不抛，不影响后续主流程——此时向 Sumsub
  // 提交 / 发邮件的转换会退回内置兜底，认不出的 assetId 原样通过。内部匹配仍然用原始 assetId。
  // If the public lookup table (chosen by this workspace's network type, mainnet/testnet) lacks this assetId, Fireblocks
  // is queried once (the asset once + its chain once, the result written to the table); with the table already holding
  // it, no request is sent. Never throws and doesn't affect the main flow after it — the conversion used when
  // submitting to Sumsub / sending emails then falls back to the built-in table, and an unrecognised assetId passes
  // through unchanged. Internal matching still uses the raw assetId. See docs/ASSET_CODE_MAPPING.md.
  await assetCodeService.ensureAsset(data.assetId, workspaceId);
  const srcType  = data.source?.type || '';
  const dstType  = data.destination?.type || '';
  const isVaultSrc  = ['VAULT_ACCOUNT', 'INTERNAL_WALLET'].includes(srcType);
  const isVaultDest = ['VAULT_ACCOUNT', 'INTERNAL_WALLET'].includes(dstType);
  // 外部 → 我方 vault = 入金；我方 vault → 外部 = 出金
  // External → our vault = inbound; our vault → external = outbound
  const direction   = (!isVaultSrc && isVaultDest) ? 'in' : 'out';

  // ── 钱包地址解析 ─────────────────────────────────────
  // ── Wallet address resolution ─────────────────────────────────────
  let fromWallet = (data.sourceAddress      || '').trim();
  let toWallet   = (data.destinationAddress || '').trim();

  if (!fromWallet) fromWallet = await resolveAddress(data.source,      data.assetId, workspaceId, '发送方') || '';
  if (!toWallet)   toWallet   = await resolveAddress(data.destination, data.assetId, workspaceId, '接收方') || '';

  // 最终回退：使用 walletId（部分事件类型会提供）
  // Final fallback: use walletId (provided by some event types)
  if (!fromWallet) fromWallet = data.source?.walletId || null;
  if (!toWallet)   toWallet   = data.destination?.walletId || null;

  // customerRefId 若含 @ 则视为邮箱，否则使用默认通知邮箱
  // If customerRefId contains @, treat it as an email, otherwise use the default notification email
  const refId     = data.customerRefId || data.source?.customerRefId || '';
  const userEmail = (refId && refId.includes('@')) ? refId : (config.mail.defaultNotifyEmail || null);

  return {
    txnId,
    fromWallet  : fromWallet  || null,
    toWallet    : toWallet    || null,
    amount      : parseFloat(data.amount) || 0,
    currencyCode: data.assetId,
    cryptoChain : data.cryptoChain        || data.assetId,
    direction,
    userId      : refId || data.source?.id || `fb_${txnId}`,
    userEmail,
    userName    : data.source?.name || data.destination?.name,
    workspaceId : workspaceId || null,
    // 出金方 Vault Account ID（webhook data.source.id），供公司客户自动化场景按 workspace+vault 匹配登记客户
    // Sender-side Vault Account ID (webhook data.source.id), used by the company-client automation
    // scenario to match a registered client by workspace+vault
    sourceVaultAccountId: data.source?.id || null,
    // 入金方 Vault Account ID（webhook data.destination.id），供上下分「入金审核」场景按
    // workspace+vault 匹配 Integral 客户映射
    // Destination-side Vault Account ID (webhook data.destination.id), used by the top-up/withdraw
    // "deposit review" scenario to match an Integral customer mapping by workspace+vault
    destinationVaultAccountId: data.destination?.id || null,
    // 交易备注（Fireblocks 交易对象的 note 字段），供上下分「出金」场景按备注匹配 Integral 客户，
    // 以及「入金审核」场景展示给人工审核参考
    // Transaction memo (the Fireblocks transaction object's note field), used by the top-up/withdraw
    // "withdraw" scenario to match an Integral customer by memo, and shown to staff during "deposit
    // review" for reference
    memo: data.note || null,
    // 真实链上交易哈希（Fireblocks webhook 的 data.txHash）。入金交易通常在被 Fireblocks
    // 发现时（即 TRANSACTION_CREATED 事件到达时）链上就已经有哈希了（Fireblocks 本来就是
    // 监测到链上转账才触发这个事件）；出金交易此时大多还没广播/确认，一般为空，要等后续
    // transaction.status.updated(COMPLETED) 事件才会有——那部分逻辑在 fireblocks-routes.js
    // 里单独处理，不经过这个函数。
    // Real on-chain transaction hash (the Fireblocks webhook's data.txHash). For inbound
    // deposits, this is usually already present by the time Fireblocks discovers the transaction
    // (i.e. when TRANSACTION_CREATED fires — Fireblocks only fires this after observing the
    // on-chain transfer in the first place); for outbound transactions it's typically still empty
    // at this point (not yet broadcast/confirmed) and only appears later via a separate
    // transaction.status.updated (COMPLETED) event — handled separately in fireblocks-routes.js,
    // not through this function.
    txHash: data.txHash || null,
  };
}

// ════════════════════════════════════════════════════════
// 核心业务：处理 TRANSACTION_CREATED / transaction.created
// Core business: handles TRANSACTION_CREATED / transaction.created
// 返回值含 txnInfo，供调用方存入事件日志
// Return value includes txnInfo, for the caller to store in the event log
// ════════════════════════════════════════════════════════
async function handleTransactionCreated(data, envName, resourceId = null, workspaceId = null) {
  const operation = data.operation || data.type || '';
  if (operation && operation !== 'TRANSFER') {
    console.log(`[FB] 非 TRANSFER 操作 (${operation})，跳过`);
    return { action: 'skipped', reason: 'non_transfer', txnInfo: null };
  }

  const txnInfo = await extractTxnInfo(data, resourceId, workspaceId);
  console.log(`[FB] TRANSACTION | txnId=${txnInfo.txnId} | dir=${txnInfo.direction} | amount=${txnInfo.amount} | from=${txnInfo.fromWallet || '?'} | to=${txnInfo.toWallet || '?'} | env=${envName || 'default'}`);

  // ── 同一本公司客户名下的内部 Vault 转账：跳过 Travel Rule，只记录，不冻结 ──
  // ── Internal Vault transfer under the same company client: skip Travel Rule, record only, no freeze ──
  // 双方都是同一个 workspace 内的 VAULT_ACCOUNT（source.type/destination.type 都是
  // 'VAULT_ACCOUNT'——同一个 webhook 天然只属于一个 workspace，不需要额外比较 workspaceId），
  // 且各自绑定的本公司客户是同一个（按 workspaceId+vaultAccountId/地址查两次
  // findClientByVaultOrAddress，两边都命中且 client.id 相同）→ 判定为客户自己内部倒仓/资金调度，
  // 不是两个不同实体之间的转账，不属于 Travel Rule 要覆盖的场景（提交上去也只会产生无意义的
  // 自我验证请求，甚至因为发送方/受益人是同一人在 Sumsub 侧被拒绝），因此整个 TR 提交
  // （出金分支1/2、入金 After Deposit 直接提交/WebSDK）全部跳过，入金也不执行冻结——
  // 用户已确认这个判断逻辑和处理方式（2026-08-08）。
  // 仍然要落一条记录到 fb-transaction-persistence-service（这也是本项目里其它自动化分支共用的
  // 同一张审计表），保留可追溯性；action 用一个独立值（不是 'skipped'），确保
  // fireblocks-routes.js 的 recordEvent() 不会因为看到 'skipped' 就整体跳过落库。
  // Both ends are VAULT_ACCOUNT within the same workspace (source.type/destination.type are both
  // 'VAULT_ACCOUNT' — a single webhook is inherently scoped to one workspace, no separate
  // workspaceId comparison needed), and each side's bound company client is the same one (queried
  // twice via findClientByVaultOrAddress by workspaceId+vaultAccountId/address, both hit and
  // client.id matches) → judged to be the client's own internal fund shuffling, not a transfer
  // between two distinct entities — not a scenario Travel Rule is meant to cover (submitting it
  // would only produce a meaningless self-verification request, and could even get rejected by
  // Sumsub for sender/beneficiary being the same person) — so the entire TR submission (outbound
  // Branch 1/2, inbound After Deposit direct-submit/WebSDK) is skipped outright, and inbound freeze
  // is not executed either — this decision logic and handling were confirmed with the user
  // (2026-08-08). Still writes a record to fb-transaction-persistence-service (the same audit
  // table shared by the other automation branches), preserving traceability; the action uses a
  // distinct value (not 'skipped'), so fireblocks-routes.js's recordEvent() doesn't skip persisting
  // it outright just because it sees 'skipped'.
  if (data.source?.type === 'VAULT_ACCOUNT' && data.destination?.type === 'VAULT_ACCOUNT') {
    const [sourceClient, destClient] = await Promise.all([
      companyClientPersist.findClientByVaultOrAddress(txnInfo.workspaceId, txnInfo.sourceVaultAccountId, txnInfo.fromWallet),
      companyClientPersist.findClientByVaultOrAddress(txnInfo.workspaceId, txnInfo.destinationVaultAccountId, txnInfo.toWallet),
    ]);
    if (sourceClient && destClient && sourceClient.id === destClient.id) {
      console.log(`[FB] 命中同一本公司客户名下的内部 Vault 转账 (clientId=${sourceClient.id})，跳过 Travel Rule 提交，不冻结`);
      return {
        action: 'internal_transfer_no_tr',
        applicantId: sourceClient.sumsub_applicant_id,
        trTxnId: null, trStatus: 'skipped_internal_same_client',
        frozen: false, frozenAt: null, emailSent: false, emailTo: null,
        sumsubApplicantId: sourceClient.sumsub_applicant_id,
        txnInfo,
      };
    }
  }

  // ── 入金：After Deposit TR + 冻结 + 通知邮件 ──
  // ── Inbound: After Deposit TR + freeze + notification email ──
  //
  // 2026-09-23：这里原本还有一段前置分支（F-19 对手方预检），按「发送方钱包 + 收款钱包」去本地
  // travel_rule_incoming_requests 表里找对手方 VASP 事先登记的预检记录，命中即决定放行或冻结。
  // 该分支已整段移除，入金一律走下面这条 After Deposit 主动查询流程，原因：
  //   1. 冗余——下面第一步就是 trService.findInboundTxn()，直接按
  //      data.type=travelRule;data.info.direction=in 去 Sumsub 查这笔入金是否已有 TR 记录。
  //      对手方若真的通过 Sumsub 网络发起过预检，那条记录就在 Sumsub 里，这一查同样能查到，
  //      existingIn.found 为真 → needsFreeze 为假 → 一样放行。本地镜像表提供不了额外信息。
  //   2. 有害——该表的登记入口不校验方向，出金记录会被登记进来且双方钱包正好存反（我方发送地址
  //      存成 destination_wallet），日后同一地址对的真实入金 findMatch 恰好命中，导致误冻结
  //      （脏行未 approved）或误放行（脏行已 approved）。已发生过一次真实误冻结事故。
  //   3. 实测无效——历史 239 行记录中，匹配到真实入金的为 0 条，归属权自动确认的为 0 条。
  // 表与只读面板保留作为审计痕迹，但不再参与任何放行/冻结决策。
  //
  // 2026-09-23: a preceding branch (F-19 counterparty precheck) used to sit here, matching the
  // deposit against locally-mirrored counterparty-initiated precheck rows by wallet pair and
  // deciding release-or-freeze from them. It has been removed entirely; inbound now always takes
  // the After Deposit path below, because: (1) it was redundant — the first step below,
  // trService.findInboundTxn(), asks Sumsub directly whether a travelRule/direction=in record
  // already exists for this deposit, which finds a genuine counterparty-initiated record just the
  // same, setting existingIn.found and skipping the freeze; (2) it was harmful — the table's
  // registration path never checked direction, so outbound records were mirrored in with both
  // wallets inverted, and a later genuine deposit on the reversed leg matched them, causing a
  // wrongful freeze (unapproved row) or a wrongful release (approved row) — one real wrongful
  // freeze already occurred; (3) it never worked — across 239 historical rows, zero ever matched a
  // real deposit and zero had ownership auto-confirmed. The table and its read-only panel are kept
  // as an audit trail but no longer take part in any release/freeze decision.
  if (txnInfo.direction === 'in') {
    let trTxnId          = null;
    let trStatus         = null;
    let sdkToken         = null;
    let sdkUrl           = null;
    let sumsubApplicantId = null;
    // Step 0 命中的已登记公司客户（若有），在函数末尾发邮件时也会用到（收件邮箱优先用其
    // notify_email、称呼优先用其 company name）——声明在这个外层作用域。identity 复用（下面
    // userId 赋值）和邮件称呼/收件地址现在用的是同一个判断依据——"是不是已登记客户"（有
    // sumsub_applicant_id），都不看 KYB 状态（与出金自动化 company-outbound-service.js
    // 2026-08-07 的调整、以及本文件 2026-08-24 的修复保持一致）。
    // The registered company client matched in Step 0 (if any) — also used when sending the email
    // at the end of this function (prefer its notify_email as the recipient, its company name as
    // the greeting). Declared in this outer scope. Identity reuse (the userId assignment below) and
    // the email greeting/recipient now share the same criterion — "is this a registered client"
    // (has a sumsub_applicant_id) — neither looks at KYB status (consistent with the 2026-08-07
    // adjustment on the outbound automation side in company-outbound-service.js, and this file's
    // own 2026-08-24 fix).
    let inboundClient = null;

    // 步骤0：收款地址若命中已登记的本公司客户 Payment Method，复用其已审核通过的身份，
    // 而不是退化生成 fb_${txnId} 占位符去建一个全新的匿名 applicant。
    // 与出金 companyOutboundService.tryHandle() 复用同一张 travel_rule_company_client_vaults
    // 登记表 + 同一个 findClientByVaultOrAddress() 查询，只是这里按入金收款方
    // destinationVaultAccountId/toWallet 匹配，出金那边按发送方 sourceVaultAccountId/fromWallet
    // 匹配——实现"登记的客户资料 + Payment Method 出入金两个方向都会被检查"。
    // 2026-08-24 修复：不再要求 KYB 已通过才复用身份——只要 Sumsub 侧已经有这个客户的
    // sumsub_applicant_id（客户创建成功那一刻就写入，不依赖 KYB 审核结果），就可以复用；
    // kyb_status 只用于「本公司客户管理」列表展示审核进度，不再作为本处的前置阻塞条件。
    // 与出金 companyOutboundService.tryHandle() 2026-08-07 的同一调整保持一致（用户已确认）——
    // 这行之前一直写着"与出金 KYB 网关调整保持同一逻辑"，但代码实际从未跟上，是遗留下来的
    // 不一致，用户 2026-08-24 指出后修复。
    // Step 0: if the recipient address matches an already-registered company client's Payment
    // Method, reuse its identity instead of falling back to a freshly generated fb_${txnId}
    // placeholder that creates a brand-new anonymous applicant.
    // Reuses the same travel_rule_company_client_vaults registry + the same
    // findClientByVaultOrAddress() lookup as outbound's companyOutboundService.tryHandle() — just
    // matched via the inbound recipient's destinationVaultAccountId/toWallet instead of outbound's
    // sender-side sourceVaultAccountId/fromWallet — so the registered client + Payment Method
    // records get checked on both the inbound and outbound side.
    //
    // Fixed 2026-08-24: no longer requires KYB to be approved before reusing identity — as long as
    // Sumsub already has this client's sumsub_applicant_id (written the moment the client is
    // created, independent of the KYB review outcome), it can be reused; kyb_status now only
    // surfaces review progress on the "Company Client Management" list, no longer a precondition
    // gate here. Matches the same 2026-08-07 adjustment already made on the outbound side in
    // companyOutboundService.tryHandle() (user-confirmed) — this comment always claimed parity with
    // that fix, but the code itself never actually caught up until the user flagged the mismatch on
    // 2026-08-24.
    try {
      inboundClient = await companyClientPersist.findClientByVaultOrAddress(
        txnInfo.workspaceId, txnInfo.destinationVaultAccountId, txnInfo.toWallet
      );
      if (inboundClient && inboundClient.sumsub_applicant_id) {
        console.log(`[FB] 入金：收款地址命中已登记公司客户 (clientId=${inboundClient.id}, externalUserId=${inboundClient.external_user_id}, kybStatus=${inboundClient.kyb_status})`);
        txnInfo.userId = inboundClient.external_user_id;
      }
    } catch (e) {
      console.warn('[FB] 入金：公司客户匹配失败，回退匿名流程:', e.message);
      inboundClient = null;
    }

    // 步骤0b：发送方地址若命中交易对手地址簿（travel_rule_counterparty_directory），直接带上
    // 已登记的完整对手方身份（姓名/公司名 + VASP internalId），而不只是钱包地址——让直接提交 API
    // （下面步骤2a）提交的入金 TR 记录尽量完整。与上面按客户 KYB 状态限制的步骤0不同，这里
    // 不要求命中条目关联本公司客户（company_client_id 可为空）——地址簿本身就是"已知对手方身份"
    // 的登记表，只要地址对得上就可以用，不需要额外验证归属。
    // Step 0b: if the sender address matches an entry in the counterparty directory
    // (travel_rule_counterparty_directory), attach its already-registered full counterparty
    // identity (name/company name + VASP internalId) — not just the wallet address — so the
    // direct-submit API (step 2a below) produces as complete an inbound TR record as possible.
    // Unlike step 0 above (gated on KYB status), this does not require the matched entry to be
    // linked to a registered company client (company_client_id may be null) — the directory is
    // itself the registry of "known counterparty identities"; a wallet match is sufficient, no
    // additional ownership check needed.
    try {
      const directoryEntry = await counterpartyDirectory.findEntryByWallet(txnInfo.fromWallet, envName, { currencyCode: txnInfo.currencyCode, workspaceId: txnInfo.workspaceId });
      if (directoryEntry) {
        console.log(`[FB] 入金：发送方地址命中交易对手地址簿 (entryId=${directoryEntry.id}, label=${directoryEntry.label || directoryEntry.wallet_address})`);
        txnInfo.counterpartyDirectoryEntry = directoryEntry;
      } else if (txnInfo.fromWallet) {
        // 未命中（含只有"待确认"条目的情况）→ 自动建一条待确认条目，供运营在「已录入对手方」页
        // 确认/补全；待确认条目不参与任何匹配，所以本笔入金仍按原有未登记流程继续处理。
        // No match (including when only a "pending" entry exists) -> auto-creates a pending entry for
        // staff to confirm/complete on the "Entered Counterparties" page; pending entries take part in
        // no matching, so this deposit carries on through the existing unregistered-sender flow.
        const pending = await counterpartyDirectory.recordPendingInboundSender({
          walletAddress: txnInfo.fromWallet, currencyCode: txnInfo.currencyCode, cryptoChain: txnInfo.cryptoChain,
          fireblocksWorkspaceId: txnInfo.workspaceId, env: envName, txnId: txnInfo.txnId, amount: txnInfo.amount,
          companyClientId: inboundClient?.id,
        });
        if (pending) console.log(`[FB] 入金：发送方地址未登记，已记录待确认对手方 (entryId=${pending.id}, wallet=${txnInfo.fromWallet}, created=${pending.inserted})`);
        // 仅在真正新建时通知收款的本公司客户「先在 Fireblocks 为这个对手方创建白名单」（重复入金只刷新、不再发；
        // 不再此时发带确认链接的邮件——地址还没白名单，对手方身份和邮箱都未知；白名单 webhook 到达后才发确认链接，
        // 见 inbound-whitelist-service.js）。notifyUnwhitelistedSender 绝不抛出。
        // Only when actually newly created, tell the receiving company client to "first create a whitelist for this
        // counterparty in Fireblocks" (repeat deposits just refresh and don't re-send; no email with a confirmation
        // link goes out now — the address isn't whitelisted, so the counterparty's identity and email are unknown;
        // the confirmation link is sent after the whitelist webhook arrives, see inbound-whitelist-service.js).
        // notifyUnwhitelistedSender never throws.
        if (pending?.inserted) await inboundWhitelist.notifyUnwhitelistedSender({ entry: pending, txnInfo, inboundClient });
      }
    } catch (e) {
      console.warn('[FB] 入金：交易对手地址簿匹配失败，回退原有流程:', e.message);
    }

    // 步骤1：查重，避免对同一笔入金重复创建 TR 交换
    // Step 1: dedup check, to avoid creating a duplicate TR exchange for the same inbound deposit
    // 查重键必须用真实链上哈希（txHash，与提交时 info.paymentTxnId 用的是同一个值，见
    // travel-rule.service.js 的 createInboundTravelRule() 注释）——不能退回 fbTxnId，因为提交时
    // 拿不到真实哈希就根本不会写 paymentTxnId 这个字段，用 fbTxnId 去查只会查不到任何结果。
    // txHash 不可用时直接传 null/undefined 给 findInboundTxn，它会自动退化为按发送方钱包+
    // 接收方钱包+金额(±1)查询。
    // The dedup key must be the real on-chain hash (txHash — the same value used for
    // info.paymentTxnId at submission time, see the comment on createInboundTravelRule() in
    // travel-rule.service.js) — it cannot fall back to fbTxnId, because when the real hash isn't
    // available at submission time the paymentTxnId field is never written at all, so querying by
    // fbTxnId would just never match anything. When txHash is unavailable, null/undefined is
    // passed to findInboundTxn as-is, which automatically falls back to querying by sender wallet +
    // recipient wallet + amount (±1).
    const existingIn = await trService.findInboundTxn(txnInfo.txHash, txnInfo.toWallet, envName, {
      counterpartyWallet: txnInfo.fromWallet,
      amount: txnInfo.amount,
    });
    if (existingIn.found) {
      console.log(`[FB] 入金：已有 TR case (id=${existingIn.txnId})，跳过创建`);
      trTxnId  = existingIn.txnId;
      trStatus = 'existing';
    }

    // 步骤2：立即冻结 Fireblocks 入金交易——提前到 TR 提交（下面的步骤2a/2b）之前，而不是像
    // 此前那样放在提交之后。原来的顺序有一个真实存在的竞态：Sumsub 收到提交请求后可能几乎瞬间
    // 就完成审核、推 applicantKytTxnApproved webhook 回来（sandbox 环境或配置了自动审核规则时
    // 很容易发生），如果这个 webhook 比我们自己的冻结 API 调用还快，freeze-coordinator 收到
    // approved 时 freeze-store 里还没有任何登记记录，会判定"无对应冻结记录,无需操作"直接跳过；
    // 冻结紧接着才真正发生，但已经没有人会在事后重新触发这次解冻检查了，交易就永久卡在冻结
    // 状态（实测复现过：TR 创建/批准两个 webhook 均先于冻结 API 调用完成而到达）。把冻结提前到
    // 这里、在任何会触发 Sumsub webhook 的调用之前完成，从根上消除这个时间窗口——不管 Sumsub
    // 审核多快，我们自己的 freeze-store 登记（尤其是 'fb:' 前缀 key，见
    // freeze-coordination.service.js 的匹配优先级调整）在它之前就已经就位。
    // applicantId/kytTxnId 此时还不知道（要等下面步骤2a/2b 提交成功才知道），先按 null 登记
    // entry 引用，提交成功后原地补上这两个字段（同一个对象引用，freeze-store 里已经登记的
    // 'fb:' key 自动跟着更新，不需要重新 set）。
    //
    // Step 2: freeze the Fireblocks inbound transaction immediately — moved ahead of TR submission
    // (steps 2a/2b below) instead of after it, as it used to be. The previous order had a real
    // race: Sumsub can finish reviewing and push the applicantKytTxnApproved webhook back almost
    // instantly after receiving the submission (easy to hit in sandbox, or with an auto-review rule
    // configured); if that webhook beats our own freeze API call, freeze-coordinator finds nothing
    // registered in freeze-store yet when handling the approval, logs "no matching freeze record,
    // no action needed" and moves on — the freeze then actually happens moments later, with nothing
    // left to re-trigger the unfreeze check afterward, leaving the transaction stuck frozen forever
    // (reproduced in practice: both the Created and Approved webhooks arrived before the freeze API
    // call even completed). Moving the freeze here, ahead of any call that could trigger a Sumsub
    // webhook, closes that window at the root — no matter how fast Sumsub reviews, our own
    // freeze-store registration (particularly the 'fb:'-prefixed key, see the matching-priority
    // change in freeze-coordination.service.js) is already in place before it. applicantId/kytTxnId
    // aren't known yet at this point (only known once steps 2a/2b below succeed), registered as null
    // for now and backfilled onto the same entry object afterward (the 'fb:' key already registered
    // in freeze-store updates automatically along with it, no re-set needed).
    let frozen      = false;
    let frozenAt    = null;
    let freezeEntry = null;
    const needsFreeze = !existingIn.found;
    if (needsFreeze && fbClient.isConfigured(txnInfo.workspaceId)) {
      try {
        await fbClient.freezeTransaction(txnInfo.txnId, txnInfo.workspaceId);
        frozen   = true;
        frozenAt = new Date().toISOString();
        freezeEntry = {
          fbTxnId: txnInfo.txnId, direction: 'in', frozenAt, frozen: true,
          workspaceId: txnInfo.workspaceId || null,
          applicantId: null,
          kytTxnId: null,
        };
        freezeStore.set(`fb:${txnInfo.txnId}`, freezeEntry);
        // 同步持久化到数据库（best-effort，不 await——数据库不可用/写入失败绝不能影响冻结本身
        // 已经成功这个事实，freeze-store.js 里的内存映射才是当前请求里驱动解冻的真正依据）
        // Also persisted to the database (best-effort, not awaited — DB unavailability/write
        // failure must never affect the fact that the freeze itself already succeeded; the
        // in-memory mapping in freeze-store.js remains the actual source of truth driving
        // unfreezing within this request)
        inboundFreezePersist.register({
          fbTxnId: txnInfo.txnId, kytTxnId: null, applicantId: null,
          direction: 'in', workspaceId: txnInfo.workspaceId || null, frozenAt,
        });
        console.log(`[FB] 入金：交易已冻结 fbTxnId=${txnInfo.txnId}`);
      } catch (e) {
        console.warn('[FB] 入金：冻结失败（交易可能已结算或不支持冻结）:', e?.response?.data || e.message);
      }
    }

    // existingIn.found 的情况已经在上面处理过（trStatus='existing'），这里不需要再做任何事，
    // 只有未命中查重时才需要走 TR 提交
    // The existingIn.found case was already handled above (trStatus='existing') — nothing further
    // needed here; TR submission only runs on a dedup miss
    if (!existingIn.found && txnInfo.fromWallet && txnInfo.toWallet) {
      // 步骤2a：优先尝试直接 API（POST /resources/applicants/{applicantId}/kyt/txns/-/data）。
      // Sumsub 返回 2xx（无论业务状态是 created 还是 onHold）都视为成功，不进入下面的 catch、
      // 不触发降级——onHold 是"已提交、等待人工审核"的正常结果，不是失败。
      // 2026-08-08 修复：createInboundTravelRule() 现在要求调用方传入已解析好的 applicant（与
      // 出金分支1 submitTravelRuleAutomated() 同一分工方式），且要求 txnInfo.txHash 非空（Sumsub
      // 官方文档规定 info.paymentTxnId 是 After Deposit 场景必填字段）——本文件头部注释已说明
      // 入金交易在 TRANSACTION_CREATED 阶段通常已有 txHash，这里缺失/解析失败都会被下面的 catch
      // 统一捕获降级为 WebSDK，不需要额外判断。
      // Step 2a: try the direct API first (POST
      // /resources/applicants/{applicantId}/kyt/txns/-/data). Any 2xx response from Sumsub
      // (regardless of business status — created or onHold) counts as success and never enters the
      // catch below, never triggers the fallback — onHold means "submitted, pending manual
      // review", not a failure.
      // Fixed 2026-08-08: createInboundTravelRule() now requires the caller to pass an
      // already-resolved applicant (same division of labor as outbound Branch 1's
      // submitTravelRuleAutomated()), and requires txnInfo.txHash to be non-empty (the official
      // Sumsub docs mandate info.paymentTxnId for the After Deposit scenario) — the header comment
      // on extractTxnInfo() in this file already notes txHash is usually already present by the
      // TRANSACTION_CREATED stage for inbound deposits; either a missing hash or a resolution
      // failure here is uniformly caught by the catch below and falls back to WebSDK, no extra
      // branching needed.
      try {
        // 2026-08-12 用户明确要求：这条路径解析/创建的 applicant 类型无法从 Fireblocks webhook
        // 数据里可靠推断（对方钱包地址不带身份信息），用户确认这类未登记发送方应按 company 处理，
        // 不再依赖 getOrCreateApplicant() 的 individual 默认值。
        // 2026-08-12 per explicit user instruction: the applicant type resolved/created on this path
        // can't be reliably inferred from Fireblocks webhook data alone (a wallet address carries no
        // identity info); the user confirmed these unregistered senders should be treated as company,
        // no longer relying on getOrCreateApplicant()'s individual default.
        const { applicant } = await applicantService.getOrCreateApplicant(txnInfo.userId, {
          type: 'company', levelName: await levelSettings.getKycLevelCompany(), env: envName,
        });
        sumsubApplicantId = applicant.id;
        const trResult    = await trService.createInboundTravelRule(applicant, inboundClient?.source_key ? { ...txnInfo, sourceKey: inboundClient.source_key } : txnInfo, envName);
        trTxnId  = trResult.id || trResult.txnId || null;
        trStatus = trResult.status || 'created';
        console.log(`[FB] 入金：TR 已提交 (id=${trTxnId}, status=${trStatus})`);
      } catch (e) {
        // 步骤2b：直接 API 只要没成功（HTTP 层面报错，包括缺少链上哈希、KYB 未过导致 Sumsub 侧
        // 校验失败等各种原因），一律降级为 WebSDK 方式兜底。sumsubApplicantId 若已在上面的 try
        // 里成功解析过就直接复用，避免重复调用 getOrCreateApplicant()；未解析成功（如那一步本身
        // 就失败了）则在这里重新尝试一次。
        // Step 2b: whenever the direct API doesn't succeed (an HTTP-level error — including a
        // missing on-chain hash, Sumsub-side validation failing because KYB hasn't passed, etc.),
        // unconditionally falls back to the WebSDK approach. Reuses sumsubApplicantId if it was
        // already resolved successfully in the try block above (avoiding a redundant
        // getOrCreateApplicant() call); if that resolution itself failed, retries it here.
        console.warn('[FB] 入金：直接 API 提交未成功，降级为 WebSDK 方式:', e?.response?.data || e.message);
        try {
          if (!sumsubApplicantId) {
            // 同上（步骤2a），2026-08-12 起统一按 company 创建
            // Same as above (Step 2a) — created as company as of 2026-08-12
            const { applicant } = await applicantService.getOrCreateApplicant(txnInfo.userId, {
              type: 'company', levelName: await levelSettings.getKycLevelCompany(), env: envName,
            });
            sumsubApplicantId = applicant.id;
          }
          const tokenData = await trService.initInboundWebSDK({ ...txnInfo, levelName: await levelSettings.getTrLevelName() }, envName);
          sdkToken  = tokenData.token;
          sdkUrl    = trService.resolveSdkUrl(tokenData, 'in');
          trStatus  = 'sdk_created';
          console.log(`[FB] 入金：WebSDK token 已生成 (After Deposit 降级方案)`);
        } catch (sdkErr) {
          console.error('[FB] 入金：WebSDK 生成失败:', sdkErr?.response?.data || sdkErr.message);
          trStatus = 'error';
          // 直接 API 和 WebSDK 兜底都失败——彻底没有任何链接/记录产生，下面步骤4的邮件逻辑
          // 会因为 sdkUrl 为空直接跳过（"暂无需客户操作的链接，跳过通知邮件"），这是四个提交
          // 入口里唯一一个连提交失败都完全没有通知的场景，单独在这里补一封
          // Both the direct API and the WebSDK fallback failed — nothing at all was produced. Step
          // 4's email logic below will skip outright since sdkUrl stays empty ("no link needing
          // customer action, skipping notification email") — this was the one submission entry
          // point out of four where an outright submission failure had zero notification; added here
          await trApplicationNotify.notifySubmissionFailed({
            scenario: 'automated_inbound', direction: 'in',
            applicantLabel: inboundClient?.company_info?.companyName || txnInfo.userId, applicantWallet: txnInfo.toWallet,
            counterpartyLabel: txnInfo.counterpartyDirectoryEntry?.label, counterpartyWallet: txnInfo.fromWallet,
            amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, cryptoChain: txnInfo.cryptoChain,
            errorMessage: JSON.stringify(sdkErr?.response?.data || sdkErr.message),
          });
        }
      }
    } else if (!existingIn.found) {
      console.warn('[FB] 入金：钱包地址不完整，跳过 TR 提交');
      trStatus = 'skipped_no_wallets';
    }

    // 提交时如果还没有真实链上哈希（没提交 info.paymentTxnId 字段），登记一条待补全条目，等
    // transaction.status.updated(COMPLETED) 带来真实哈希后由 tr-hash-sync-service.js 通过
    // updateTravelRuleHash() 补进 Sumsub 记录——这套机制原本只用于出金分支1/2，现在入金也复用，
    // 不需要新增任何 store/服务（travel_rule_hash_sync_pending 表按 fbTxnId 做主键，不关心方向）。
    // sdk_created 场景此时 trTxnId 还不知道（要等 applicantKytTxnCreated webhook 才补全），
    // 传 null 占位，与出金分支2的登记方式完全一致。
    // If there was no real on-chain hash yet at submission time (info.paymentTxnId was never
    // submitted), registers a pending-backfill entry so that once transaction.status.updated
    // (COMPLETED) delivers the real hash, tr-hash-sync-service.js fills it into the Sumsub record
    // via updateTravelRuleHash() — this mechanism was originally outbound-Branch-1/2-only, now
    // reused for inbound too, no new store/service needed (the travel_rule_hash_sync_pending table
    // is keyed by fbTxnId and doesn't care about direction). In the sdk_created scenario, trTxnId
    // isn't known yet at this point (filled in later via the applicantKytTxnCreated webhook), so
    // null is passed as a placeholder — exactly matching how outbound Branch 2 registers.
    if (!txnInfo.txHash && (trStatus === 'created' || trStatus === 'sdk_created')) {
      try {
        await trHashSync.registerPendingSync({ fbTxnId: txnInfo.txnId, applicantId: sumsubApplicantId, env: envName, kytTxnId: trTxnId || null });
      } catch (_) { /* 静默忽略，不影响主流程返回值 / silently ignore, does not affect the main flow's return value */ }
    }

    // 步骤3：补全冻结记录里的 applicantId/kytTxnId——冻结本身已经在步骤2（提交之前）完成过了，
    // 这里只是把刚刚提交成功后才知道的这两个值，原地写回同一个 entry 对象（freeze-store 里
    // 已经登记的 'fb:' key 引用的就是这个对象，字段更新后自动跟着生效，不需要重新 set），并
    // 补注册 trTxnId/'app:'两个 key，供其它仍然依赖这两个 key 查找的路径使用（即便现在 'fb:'
    // 已经是最可靠的主路径，多注册几个 key 也是无害的冗余，不会互相覆盖出错）。
    // Step 3: backfill applicantId/kytTxnId onto the freeze record — the freeze itself already
    // happened in step 2 (before submission); this just writes the two values, only known now that
    // submission has succeeded, back onto the same entry object (the 'fb:' key already registered
    // in freeze-store references this same object, so the field update takes effect automatically,
    // no re-set needed), and additionally registers the trTxnId/'app:' keys for any other path that
    // still relies on them (harmless redundancy even though 'fb:' is now the primary reliable path —
    // they don't conflict with each other).
    if (freezeEntry) {
      freezeEntry.applicantId = sumsubApplicantId || null;
      freezeEntry.kytTxnId    = trTxnId || null;
      if (trTxnId)           freezeStore.set(trTxnId, freezeEntry);
      if (sumsubApplicantId) freezeStore.set(`app:${sumsubApplicantId}`, freezeEntry);
      inboundFreezePersist.register({
        fbTxnId: txnInfo.txnId, kytTxnId: trTxnId || null, applicantId: sumsubApplicantId || null,
        direction: 'in', workspaceId: txnInfo.workspaceId || null, frozenAt,
      });
    }

    // 步骤4：仅在这一步已经拿到真实 SDK 链接（trStatus==='sdk_created'，即直接 API 同步失败、
    // 退回 WebSDK 兜底的场景）时才发信——此时链接就是客户完成 TR 的唯一入口，不发不行。
    // trStatus==='created'（直接 API 成功）此刻还没有 sdkUrl，且大多数这类交易根本不会进
    // onHold、无需客户做任何事，2026-08-10 改为不再发"已收到/处理中"这类无实质内容的通知——
    // 真正需要客户操作时（收到 applicantKytOnHold 且查到待处理 action），由
    // unhosted-wallet-service.js 的 onHold 补救逻辑单独生成链接并发信，不在这里重复通知。
    // 收件邮箱/称呼：Step 0 命中已登记公司客户时优先用其 notify_email/company name（与出金自动化
    // 场景1的路由方式保持一致，不看 KYB 状态——这是"是否已登记"的判断，不是"是否可复用身份"的判断）；
    // 未命中则退回 txnInfo.userEmail（customerRefId 猜测/默认邮箱），toName 留空由邮件模板统一显示
    // "Customer"，不使用未经验证的 Fireblocks 姓名字段。
    // Step 4: only send when this step already produced a real SDK link (trStatus==='sdk_created' —
    // the direct API failed synchronously and fell back to WebSDK) — in that case the link is the
    // client's only way to complete the TR, so it must be sent.
    // When trStatus==='created' (the direct API succeeded), there's no sdkUrl yet at this point, and
    // most such transactions never go on hold at all — no client action is ever needed. As of
    // 2026-08-10 this no longer sends a content-free "received/processing" notice for that case —
    // when client action genuinely becomes necessary (applicantKytOnHold arrives and a pending
    // action is found), unhosted-wallet-service.js's onHold remediation generates the link and sends
    // its own email; this step doesn't duplicate that notification.
    // Recipient/greeting: when Step 0 matched a registered company client, prefer its
    // notify_email/company name (consistent with outbound automation Scenario 1's routing —
    // regardless of KYB status, since this is a "is it registered" question, not an "is identity
    // reuse safe" question); on no match, falls back to txnInfo.userEmail (the customerRefId
    // guess/default mailbox), with toName left unset so the email template uniformly shows
    // "Customer" rather than an unverified Fireblocks name field.
    const notifyEmail = inboundClient?.notify_email || txnInfo.userEmail;
    const notifyName  = inboundClient?.company_info?.companyName;
    let emailSent = false;
    if (sdkUrl && notifyEmail) {
      await notify.sendTransactionEmail({ toEmail: notifyEmail, toName: notifyName, sdkUrl, txnInfo });
      emailSent = true;
    } else if (sdkUrl) {
      console.warn('[FB] 入金：无目标邮箱，跳过发送');
    } else {
      console.log(`[FB] 入金：TR 提交完成 (status=${trStatus})，暂无需客户操作的链接，跳过通知邮件`);
    }
    return { action: 'inbound_tr', trTxnId, trStatus, frozen, frozenAt, emailSent, emailTo: notifyEmail || null, sdkToken: sdkToken || null, sumsubApplicantId: sumsubApplicantId || null, txnInfo };
  }

  // ── 出金：钱包地址校验 ────────────────────────────────
  // ── Outbound: wallet address validation ────────────────────────────────
  if (!txnInfo.fromWallet || !txnInfo.toWallet) {
    console.warn('[FB] 出金缺少钱包地址，跳过 TR 流程');
    return { action: 'skipped', reason: 'missing_wallets', txnInfo };
  }

  // ── 场景1（本公司客户 → 外公司客户，预先登记 + 全自动）：按 Workspace + Vault/地址匹配已登记的
  // 本公司客户，命中则本模块全权接管这笔交易（成功/待 WebSDK 补全/出错都算"已处理"），不再走下面
  // 通用的动态 applicant 查找/创建流程；未命中（多数交易，包括所有未登记场景）原样回退，行为不变。
  // ── Scenario 1 (our company client → external company client, pre-registered + fully automated):
  // matches a registered company client by Workspace + Vault/address. On a match, this module takes
  // full ownership of the transaction (success / pending WebSDK completion / error all count as
  // "handled") and skips the generic dynamic applicant lookup/creation flow below; on no match (the
  // common case, including every unregistered scenario) it falls through unchanged.
  const companyResult = await companyOutboundService.tryHandle(txnInfo, envName);
  if (companyResult.handled) return companyResult;

  // 检查/创建发送方 applicant（分支1/2共用；应用了新的全自动出金决策后，
  // Check/create the sender applicant (shared by Branch 1/2; after applying the new fully automated outbound decision,
  // applicant 身份信息本身直接来自 Sumsub 返回值，不需要额外查数据库）
  // the applicant identity info itself comes directly from the Sumsub return value, no extra database lookup needed)
  // 走到这里说明公司出金自动化场景1已经判定发送方不是已登记的本公司客户——2026-08-12 用户明确
  // 要求这类未注册发送方一律按 company 创建，不再依赖默认的 individual。
  // Reaching here means company-outbound automation Scenario 1 already determined the sender isn't a
  // registered company client — per the user's explicit 2026-08-12 instruction, these unregistered
  // senders are now always created as company, no longer relying on the individual default.
  const { applicant } = await applicantService.getOrCreateApplicant(txnInfo.userId, {
    type: 'company', levelName: await levelSettings.getKycLevelCompany(), env: envName,
  });

  // ── 分支1（全自动）：已知受益人身份 + 对方 VASP，直接提交 TR，跳过 SDK ──
  // 只查该 applicant 专属的 Sumsub 验证过档案（source='sumsub_verified'，见
  // counterparty-directory-service.js），不像 company-outbound-service.js 场景1那样回退查人工
  // 地址簿——通用分支1覆盖所有未登记公司客户的出金交易，风险面比"仅限已登记公司客户"的场景1大得多，
  // 引入未经验证的人工数据兜底需要单独评估，本次合并存储不改变这条判断的风险边界。
  // ── Branch 1 (fully automated): known beneficiary identity + counterparty VASP, submit TR
  // directly, skip SDK. Only looks up this applicant's own Sumsub-verified profile
  // (source='sumsub_verified', see counterparty-directory-service.js) — unlike
  // company-outbound-service.js's Scenario 1, it does NOT fall back to a manual directory entry:
  // this generic Branch 1 covers every outbound transaction from any unregistered client, a much
  // larger risk surface than Scenario 1's "registered company clients only", so introducing an
  // unverified manual fallback here would need its own separate risk sign-off — this storage merge
  // does not change that risk boundary.
  const verifiedEntry = await counterpartyDirectory.findVerifiedProfile({
    applicantId       : applicant.id,
    counterpartyWallet: txnInfo.toWallet,
    env               : envName,
    currencyCode      : txnInfo.currencyCode,
  });
  const counterpartyProfile = verifiedEntry ? {
    counterparty_type: verifiedEntry.counterparty_type,
    counterparty_info: verifiedEntry.counterparty_info,
    counterparty_vasp_internal_id: verifiedEntry.vasp_internal_id,
    counterparty_external_user_id: verifiedEntry.external_user_id,
  } : null;

  if (counterpartyProfile) {
    console.log(`[FB] 分支1（全自动）：已有受益人档案 (applicantId=${applicant.id})，直接提交 TR`);
    // 此前这里没有 try/catch——提交失败会一路冒泡到 webhook 顶层的 catch-all，只打日志，没有任何
    // 通知，是四个提交入口里唯一一个连"提交失败"都完全无声的。补上，失败仍然继续往上抛（不改变
    // 既有的错误传播行为，只是在抛出前补一封内部通知邮件，见 tr-application-notify-service.js）。
    // No try/catch previously existed here — a submission failure would bubble all the way up to
    // the webhook's top-level catch-all, only logged, with zero notification — the one submission
    // entry point out of four that was completely silent even on outright failure. Added here; the
    // error still propagates afterward (existing propagation behavior unchanged), just with an
    // internal notification email sent first (see tr-application-notify-service.js).
    let result;
    try {
      result = await trService.submitTravelRuleAutomated(applicant, txnInfo, counterpartyProfile, envName);
    } catch (e) {
      await trApplicationNotify.notifySubmissionFailed({
        scenario: 'automated_outbound_branch1', direction: 'out',
        applicantLabel: applicant.id, applicantWallet: txnInfo.fromWallet,
        counterpartyLabel: counterpartyProfile.counterparty_info?.fullName, counterpartyWallet: txnInfo.toWallet,
        amount: txnInfo.amount, currencyCode: txnInfo.currencyCode, cryptoChain: txnInfo.cryptoChain,
        errorMessage: JSON.stringify(e?.response?.data || e.message),
      });
      throw e;
    }
    console.log(`[FB] 分支1 完成：applicantId=${applicant.id}`);

    // 登记待回传哈希条目：全自动提交此时已知 Sumsub KYT 记录 ID，只等链上交易完成
    // Register a pending hash sync entry: for the fully automated submission the Sumsub KYT record ID is already known at this point, just waiting for the on-chain transaction to complete
    try {
      await trHashSync.registerPendingSync({
        fbTxnId    : txnInfo.txnId,
        applicantId: applicant.id,
        env        : envName,
        kytTxnId   : result?.id || result?.txnId || null,
      });
    } catch (_) { /* 静默忽略，不影响主流程返回值 / silently ignore, does not affect the main flow's return value */ }

    // trTxnId 补充在顶层（而不仅仅嵌在 result 里），供 fireblocks-routes.js 的 recordEvent() 落库到
    // fb_transaction_persistence_service 的 tr_txn_id 列——unhosted-wallet-service.js 等后续按
    // kytTxnId 反查交易归属的场景都依赖这一列被正确填充
    // trTxnId is also surfaced at the top level (not just nested in result) so that
    // fireblocks-routes.js's recordEvent() persists it into fb_transaction_persistence_service's
    // tr_txn_id column — later scenarios like unhosted-wallet-service.js that look up a
    // transaction's owner by kytTxnId depend on this column being correctly populated
    return { action: 'direct_submit', applicantId: applicant.id, trTxnId: result?.id || result?.txnId || null, result, emailSent: false, txnInfo };
  }

  // ── 分支2：无已知受益人档案，走 WebSDK 收集（逻辑与之前完全一致）──────
  // ── Branch 2: no known beneficiary profile, go through WebSDK collection (logic identical to before) ──────
  console.log(`[FB] 分支2：无受益人档案，生成 WebSDK`);
  const tokenData = await trService.initWebSDKToken(txnInfo.userId, { ...txnInfo, levelName: await levelSettings.getTrLevelName() }, envName);

  // 登记待回传哈希条目：分支2此时 Sumsub KYT 记录尚未生成（要等用户完成 WebSDK 后
  // Register a pending hash sync entry: in Branch 2 the Sumsub KYT record isn't generated yet at this point (only known after the user completes the WebSDK
  // Sumsub 推送 applicantKytTxnCreated Webhook 才知道），先传 kytTxnId=null 占位
  // and Sumsub pushes the applicantKytTxnCreated Webhook), so pass kytTxnId=null as a placeholder for now
  try {
    await trHashSync.registerPendingSync({
      fbTxnId    : txnInfo.txnId,
      applicantId: applicant.id,
      env        : envName,
    });
  } catch (_) { /* 静默忽略 */ /* silently ignore */ }

  // 登记待捕获受益人档案条目：等 WebSDK 完成、Sumsub 审核通过后，
  // Register a pending capture entry: once WebSDK completes and Sumsub review is approved,
  // 自动把这次收集到的受益人身份 + VASP 写入数据库，供下次同一 (applicant, 对方钱包) 自动提交
  // automatically write the beneficiary identity + VASP collected this time into the database, for automatic submission next time for the same (applicant, counterparty wallet)
  try {
    await counterpartyCapture.registerPendingCapture({
      fbTxnId           : txnInfo.txnId,
      applicantId       : applicant.id,
      senderWallet      : txnInfo.fromWallet,
      counterpartyWallet: txnInfo.toWallet,
      currencyCode      : txnInfo.currencyCode,
      cryptoChain       : txnInfo.cryptoChain,
      env               : envName,
    });
  } catch (_) { /* 静默忽略 */ /* silently ignore */ }

  // 未登记本公司客户（走到这里说明 companyOutboundService.tryHandle() 已经查过、未命中），
  // 没有可信的公司名来源可用——不传 toName，邮件模板统一显示 "Customer"，不使用
  // txnInfo.userName（未经验证的 Fireblocks 实体名称字段）
  // Not a registered company client (reaching here means companyOutboundService.tryHandle()
  // already checked and found no match) — no trustworthy company-name source is available; toName
  // is omitted so the email template uniformly shows "Customer", instead of txnInfo.userName (an
  // unverified Fireblocks entity name field)
  let emailSent = false;
  if (txnInfo.userEmail) {
    await notify.sendTransactionEmail({ toEmail: txnInfo.userEmail, sdkUrl: trService.resolveSdkUrl(tokenData, 'out'), txnInfo });
    emailSent = true;
  } else {
    console.warn('[FB] 分支2：无目标邮箱，跳过发送');
  }

  console.log(`[FB] 分支2 完成：applicantId=${applicant.id}, emailSent=${emailSent}`);
  return { action: 'websdk_created', applicantId: applicant.id, emailSent, emailTo: txnInfo.userEmail || null, txnInfo };
}

module.exports = {
  extractTxnInfo,
  handleTransactionCreated,
};
