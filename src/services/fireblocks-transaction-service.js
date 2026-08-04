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
const counterpartyProfileService = require('./counterparty-profile-service');
const counterpartyCapture        = require('./counterparty-profile-capture-service');
const incomingRequestPersist     = require('./incoming-request-persistence-service');
const companyOutboundService     = require('./company-outbound-service');
const companyClientPersist       = require('./company-client-persistence-service');
const counterpartyDirectory      = require('./counterparty-directory-service');
const inboundFreezePersist       = require('./inbound-freeze-persistence-service');

/**
 * 解析 source/destination 其中一端(entity)的原始链上地址,当 webhook payload 未直接带
 * sourceAddress/destinationAddress 时使用(常见于跨 Workspace 转账,或转给已加入白名单的
 * External/Internal Wallet 而非直接填写地址的场景——此时 entity 只有
 * { type, id, name, subType },没有原始地址)。
 *
 * 解析顺序(每一步都按 entity.type 分派到对应的 Fireblocks 概念,不再对所有类型都套用
 * "vault 账户"接口——这是修复前的问题所在:EXTERNAL_WALLET/INTERNAL_WALLET 的 id 根本不是
 * 合法的 vault account id,套用 vault 接口只会 404):
 *   1. 实时调用 Fireblocks API 按类型查询(VAULT_ACCOUNT → getVaultAddress,
 *      EXTERNAL_WALLET → getExternalWalletAsset, INTERNAL_WALLET → getInternalWalletAsset)
 *   2. 实时查询未命中(未配置该 Workspace 凭证、接口临时不可用、或目标属于我们没有 API 权限
 *      访问的对方 Workspace 等)→ 回退查询本地"中间表"缓存(按 entity 类型分别查
 *      fireblocks_vault_addresses / fireblocks_whitelisted_addresses,需提前手动"同步"过)
 * 两步都未命中则返回 null,调用方会再退到 walletId 字段、最终整体判定为地址缺失。
 *
 * Resolves the raw on-chain address for one side (entity) of source/destination, used when the
 * webhook payload doesn't directly carry sourceAddress/destinationAddress (common for
 * cross-workspace transfers, or transfers to a whitelisted External/Internal Wallet selected by
 * name rather than a directly-entered address — in which case entity only has
 * { type, id, name, subType }, no raw address).
 *
 * Resolution order (each step dispatches by entity.type to the matching Fireblocks concept,
 * instead of applying the "vault account" endpoint to every type — which was the bug: an
 * EXTERNAL_WALLET/INTERNAL_WALLET id is simply not a valid vault account id, so applying the vault
 * endpoint to it just 404s):
 *   1. Live Fireblocks API call dispatched by type (VAULT_ACCOUNT → getVaultAddress,
 *      EXTERNAL_WALLET → getExternalWalletAsset, INTERNAL_WALLET → getInternalWalletAsset)
 *   2. Live query miss (no credentials configured for that Workspace, endpoint temporarily
 *      unavailable, or the target belongs to a counterparty Workspace we have no API access to,
 *      etc.) → falls back to the local "intermediate table" cache (queries
 *      fireblocks_vault_addresses / fireblocks_whitelisted_addresses by entity type, which must
 *      have been synced beforehand via the manual "sync" action)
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

  if (fbClient.isConfigured(workspaceId)) {
    try {
      let address = null;
      if (type === 'VAULT_ACCOUNT') {
        address = await fbClient.getVaultAddress(id, assetId, workspaceId);
      } else if (type === 'EXTERNAL_WALLET') {
        address = await fbClient.getExternalWalletAsset(id, assetId, workspaceId);
      } else if (type === 'INTERNAL_WALLET') {
        address = await fbClient.getInternalWalletAsset(id, assetId, workspaceId);
      }
      if (address) {
        console.log(`[FB] ${label}钱包实时查询命中: type=${type} id=${id} → ${address}`);
        return address;
      }
    } catch (e) {
      console.warn(`[FB] ${label}钱包实时查询失败 (type=${type} id=${id} asset=${assetId}):`, e?.response?.data || e.message);
    }
  } else {
    console.warn(`[FB] Workspace(${workspaceId || 'default'}) 未配置 Fireblocks API 凭证，${label}钱包改走中间表查询`);
  }

  // 中间表兜底：按 entity 类型查对应的本地缓存
  // Intermediate-table fallback: queries the matching local cache by entity type
  if (type === 'VAULT_ACCOUNT') {
    const cached = await vaultAddressService.resolveVaultAddress({ workspaceId, vaultAccountId: id, assetId });
    if (cached?.address) {
      console.log(`[FB] ${label}钱包中间表命中: vault=${id} → ${cached.address}`);
      return cached.address;
    }
  } else if (type === 'EXTERNAL_WALLET' || type === 'INTERNAL_WALLET') {
    const cached = await whitelistAddressService.resolveWallet({ workspaceId, walletType: type, walletId: id, assetId });
    if (cached?.address) {
      console.log(`[FB] ${label}钱包中间表命中: ${type}=${id} → ${cached.address}`);
      return cached.address;
    }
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
    currencyCode: data.assetId            || 'ETH',
    cryptoChain : data.cryptoChain        || data.assetId || 'ETH',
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

  // ── 入金：先判断是否命中对手方 VASP 主动发起的预检记录 ──
  // ── Inbound: first check whether this matches a counterparty-VASP-initiated precheck record ──
  // 官方"Incoming Transfer Request"流程：对手方通过 Sumsub 网络在链上转账前主动发起 TR 数据交换，
  // 我方确认钱包归属权 + 核对受益人数据后 Sumsub 才会给出 approved/rejected。若这笔真实到账的
  // Fireblocks 交易能匹配上一条已登记的预检记录，说明合规检查已经在资金到账前完成过了：
  //   已确认归属 + 已批准 → 直接放行，不冻结、不再走下面的自主提交流程
  //   命中但未确认归属 / 被拒绝 / 仍待定 → 说明对手方无视了未通过的检查结果仍然把钱发过来了，
  //     这正是文档里强调的"不得入账"场景 → 立即冻结 + compliance_flag，交给人工确认解冻还是放行
  //   完全没有命中 → 对手方没有走预检（不在 Sumsub 网络内，或未发起），回退到原有 After Deposit
  //     自主提交流程（不变）
  // Official "Incoming Transfer Request" flow: the counterparty proactively initiates a TR data
  // exchange over the Sumsub network before the on-chain transfer, we confirm wallet ownership +
  // cross-check beneficiary data, and only then does Sumsub return approved/rejected. If this real
  // incoming Fireblocks transaction matches an already-registered precheck record, the compliance
  // check already happened before the funds arrived:
  //   ownership confirmed + approved → release immediately, no freeze, skip the self-initiated flow below
  //   matched but unconfirmed/rejected/still pending → the counterparty sent funds despite a failed
  //     check — exactly the "must not be credited" scenario the docs warn about → freeze immediately
  //     + set compliance_flag, leave it for manual review to decide whether to unfreeze or release
  //   no match at all → the counterparty never went through a precheck (not on the Sumsub network,
  //     or never initiated one) → fall back to the existing After Deposit self-initiated flow (unchanged)
  if (txnInfo.direction === 'in') {
    const precheck = await incomingRequestPersist.findMatch({ fromWallet: txnInfo.fromWallet, toWallet: txnInfo.toWallet });
    if (precheck) {
      await incomingRequestPersist.markMatched(precheck.kyt_txn_id, txnInfo.txnId);

      if (precheck.ownership_status === 'confirmed' && precheck.tr_status === 'approved') {
        console.log(`[FB] 入金：命中已批准的预检记录 (kytTxnId=${precheck.kyt_txn_id})，直接放行`);
        return {
          action: 'inbound_precheck_released', trTxnId: precheck.kyt_txn_id, trStatus: 'approved_precheck',
          frozen: false, frozenAt: null, emailSent: false, emailTo: null, sumsubApplicantId: precheck.applicant_id || null, txnInfo,
        };
      }

      console.warn(`[FB] 入金：命中的预检记录未通过（ownership=${precheck.ownership_status}, trStatus=${precheck.tr_status}），资金已到账，标记合规违规并冻结`);
      let frozen = false, frozenAt = null;
      if (fbClient.isConfigured(txnInfo.workspaceId)) {
        try {
          await fbClient.freezeTransaction(txnInfo.txnId, txnInfo.workspaceId);
          frozen = true;
          frozenAt = new Date().toISOString();
        } catch (e) {
          console.warn('[FB] 入金：合规违规场景冻结失败:', e?.response?.data || e.message);
        }
      }
      return {
        action: 'inbound_precheck_mismatch', trTxnId: precheck.kyt_txn_id, trStatus: precheck.tr_status,
        frozen, frozenAt, complianceFlag: true, emailSent: false, emailTo: null, sumsubApplicantId: precheck.applicant_id || null, txnInfo,
      };
    }
  }

  // ── 入金：After Deposit TR + 冻结 + 通知邮件（未命中任何预检记录时的回退流程）──
  // ── Inbound: After Deposit TR + freeze + notification email (fallback when no precheck record matches) ──
  if (txnInfo.direction === 'in') {
    let trTxnId          = null;
    let trStatus         = null;
    let sdkToken         = null;
    let sumsubApplicantId = null;

    // 步骤0：收款地址若命中已登记的本公司客户 Payment Method，复用其已审核通过的身份，
    // 而不是退化生成 fb_${txnId} 占位符去建一个全新的匿名 applicant。
    // 与出金 companyOutboundService.tryHandle() 复用同一张 travel_rule_company_client_vaults
    // 登记表 + 同一个 findClientByVaultOrAddress() 查询，只是这里按入金收款方
    // destinationVaultAccountId/toWallet 匹配，出金那边按发送方 sourceVaultAccountId/fromWallet
    // 匹配——实现"登记的客户资料 + Payment Method 出入金两个方向都会被检查"。
    // 只在 KYB 已通过时才复用（未通过说明 Sumsub 那边的 applicant 可能还未创建/审核完成，
    // 直接复用反而会让下面的直接提交 API 报错，不如让原有的匿名兜底流程接管更安全）。
    // Step 0: if the recipient address matches an already-registered company client's Payment
    // Method, reuse its already-approved identity instead of falling back to a freshly generated
    // fb_${txnId} placeholder that creates a brand-new anonymous applicant.
    // Reuses the same travel_rule_company_client_vaults registry + the same
    // findClientByVaultOrAddress() lookup as outbound's companyOutboundService.tryHandle() — just
    // matched via the inbound recipient's destinationVaultAccountId/toWallet instead of outbound's
    // sender-side sourceVaultAccountId/fromWallet — so the registered client + Payment Method
    // records get checked on both the inbound and outbound side.
    // Only reused when KYB is already approved (not yet approved may mean the Sumsub-side applicant
    // doesn't exist yet / hasn't finished review — reusing it would just make the direct-submit API
    // below error out; safer to let the existing anonymous fallback flow take over).
    try {
      const inboundClient = await companyClientPersist.findClientByVaultOrAddress(
        txnInfo.workspaceId, txnInfo.destinationVaultAccountId, txnInfo.toWallet
      );
      if (inboundClient && inboundClient.kyb_status === 'approved') {
        console.log(`[FB] 入金：收款地址命中已登记公司客户 (clientId=${inboundClient.id}, externalUserId=${inboundClient.external_user_id})`);
        txnInfo.userId = inboundClient.external_user_id;
      }
    } catch (e) {
      console.warn('[FB] 入金：公司客户匹配失败，回退匿名流程:', e.message);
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
      const directoryEntry = await counterpartyDirectory.findEntryByWallet(txnInfo.fromWallet, envName);
      if (directoryEntry) {
        console.log(`[FB] 入金：发送方地址命中交易对手地址簿 (entryId=${directoryEntry.id}, label=${directoryEntry.label || directoryEntry.wallet_address})`);
        txnInfo.counterpartyDirectoryEntry = directoryEntry;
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
    } else if (txnInfo.fromWallet && txnInfo.toWallet) {
      // 步骤2a：优先尝试直接 API（POST /resources/kyt/txns），需 Dashboard 启用规则包
      // Step 2a: try the direct API first (POST /resources/kyt/txns), requires the rule pack enabled in Dashboard
      try {
        const trResult    = await trService.createInboundTravelRule(txnInfo, envName);
        trTxnId           = trResult.id || trResult.txnId || null;
        trStatus          = trResult.status || 'created';
        sumsubApplicantId = trResult.applicantId || null;
        console.log(`[FB] 入金：TR 已提交 (id=${trTxnId}, status=${trStatus})`);
      } catch (e) {
        if (e?.response?.status === 404) {
          // 步骤2b：降级为 WebSDK 方式（不需要 Dashboard 规则包）
          // Step 2b: fall back to the WebSDK approach (doesn't require a Dashboard rule pack)
          console.log('[FB] 入金：直接 API 不可用(404)，降级为 WebSDK 方式');
          try {
            const { applicant } = await applicantService.getOrCreateApplicant(txnInfo.userId, { env: envName });
            sumsubApplicantId   = applicant.id;
            const tokenData     = await trService.initInboundWebSDK(txnInfo, envName);
            sdkToken  = tokenData.token;
            trStatus  = 'sdk_created';
            console.log(`[FB] 入金：WebSDK token 已生成 (After Deposit 降级方案)`);
          } catch (sdkErr) {
            console.error('[FB] 入金：WebSDK 生成失败:', sdkErr?.response?.data || sdkErr.message);
            trStatus = 'error';
          }
        } else {
          console.error('[FB] 入金：TR 提交失败:', e?.response?.data || e.message);
          trStatus = 'error';
        }
      }
    } else {
      console.warn('[FB] 入金：钱包地址不完整，跳过 TR 提交');
      trStatus = 'skipped_no_wallets';
    }

    // 提交时如果还没有真实链上哈希（没提交 info.paymentTxnId 字段），登记一条待补全条目，等
    // transaction.status.updated(COMPLETED) 带来真实哈希后由 tr-hash-sync-service.js 通过
    // updateTravelRuleHash() 补进 Sumsub 记录——这套机制原本只用于出金分支1/2，现在入金也复用，
    // 不需要新增任何 store/服务（tr-hash-sync-store.js 按 fbTxnId 做 key，不关心方向）。
    // sdk_created 场景此时 trTxnId 还不知道（要等 applicantKytTxnCreated webhook 才补全），
    // 传 null 占位，与出金分支2的登记方式完全一致。
    // If there was no real on-chain hash yet at submission time (info.paymentTxnId was never
    // submitted), registers a pending-backfill entry so that once transaction.status.updated
    // (COMPLETED) delivers the real hash, tr-hash-sync-service.js fills it into the Sumsub record
    // via updateTravelRuleHash() — this mechanism was originally outbound-Branch-1/2-only, now
    // reused for inbound too, no new store/service needed (tr-hash-sync-store.js is keyed by
    // fbTxnId and doesn't care about direction). In the sdk_created scenario, trTxnId isn't known
    // yet at this point (filled in later via the applicantKytTxnCreated webhook), so null is
    // passed as a placeholder — exactly matching how outbound Branch 2 registers.
    if (!txnInfo.txHash && (trStatus === 'created' || trStatus === 'sdk_created')) {
      try {
        trHashSync.registerPendingSync({ fbTxnId: txnInfo.txnId, applicantId: sumsubApplicantId, env: envName, kytTxnId: trTxnId || null });
      } catch (_) { /* 静默忽略，不影响主流程返回值 / silently ignore, does not affect the main flow's return value */ }
    }

    // 步骤3：冻结 Fireblocks 入金交易（等待 TR 完成后解冻）
    // Step 3: freeze the Fireblocks inbound transaction (unfreeze once TR is complete)
    // 默认冻结：走到这里说明上面已经确认过"对手方没有发起 Incoming Transfer Request 预检"
    // （否则在本函数更早的地方就已经按预检结果放行/冻结并 return 了，不会执行到这里），
    // 也就是这笔入金完全没有经过任何事先的合规检查——无论接下来 TR 提交是成功(created)、
    // 降级为 WebSDK(sdk_created)、报错(error)还是因缺钱包信息被跳过(skipped_no_wallets)，
    // 都必须先冻结、绝不能放行，否则就是资金已到账但合规检查还没做完/做不了的漏洞。
    // 唯一的例外是 trStatus==='existing'：查重命中了已有 TR case，说明这笔入金此前已经走过
    // 一次完整流程（很可能是同一笔 Fireblocks 交易的 webhook 重发），原先该做的冻结/解冻早已
    // 发生过，这里不需要也不应该重新冻结一次。
    // Freeze by default: reaching this point means the earlier check already confirmed "the
    // counterparty did NOT initiate an Incoming Transfer Request precheck" (otherwise this
    // function would have already released/frozen based on the precheck result and returned
    // earlier, never reaching here) — i.e. this deposit went through zero prior compliance
    // checking. Regardless of whether the subsequent TR submission succeeds (created), falls back
    // to WebSDK (sdk_created), errors out (error), or gets skipped for missing wallet info
    // (skipped_no_wallets), it must be frozen first and never released — otherwise funds land
    // while compliance checking is incomplete or impossible, a real gap. The only exception is
    // trStatus==='existing': the dedup check found a pre-existing TR case, meaning this deposit
    // already went through the full flow once before (most likely a redelivered webhook for the
    // same Fireblocks transaction) — whatever freeze/unfreeze needed to happen already happened,
    // freezing again here is neither necessary nor correct.
    let frozen   = false;
    let frozenAt = null;
    const needsFreeze = trStatus !== 'existing';
    if (needsFreeze && fbClient.isConfigured(txnInfo.workspaceId)) {
      try {
        await fbClient.freezeTransaction(txnInfo.txnId, txnInfo.workspaceId);
        frozen   = true;
        frozenAt = new Date().toISOString();
        // 存储映射：Sumsub TR ID / applicantId → Fireblocks txnId，供 TR 完成时解冻
        // 同时记下 workspaceId，freeze-coordinator-service 在自动解冻时需要用它选对 API Key/私钥
        // Store the mapping: Sumsub TR ID / applicantId → Fireblocks txnId, for unfreezing when TR completes
        // Also records workspaceId — freeze-coordinator-service needs it to pick the right API Key/private key when auto-unfreezing
        const entry = { fbTxnId: txnInfo.txnId, direction: 'in', frozenAt, frozen: true, workspaceId: txnInfo.workspaceId || null };
        if (trTxnId)           freezeStore.set(trTxnId,              entry);
        if (sumsubApplicantId) freezeStore.set(`app:${sumsubApplicantId}`, entry);
        // 同步持久化到数据库（best-effort，不 await——数据库不可用/写入失败绝不能影响冻结本身
        // 已经成功这个事实，freeze-store.js 里的内存映射才是当前请求里驱动解冻的真正依据）
        // Also persisted to the database (best-effort, not awaited — DB unavailability/write
        // failure must never affect the fact that the freeze itself already succeeded; the
        // in-memory mapping in freeze-store.js remains the actual source of truth driving
        // unfreezing within this request)
        inboundFreezePersist.register({
          fbTxnId: txnInfo.txnId, kytTxnId: trTxnId, applicantId: sumsubApplicantId,
          direction: 'in', workspaceId: txnInfo.workspaceId || null, frozenAt,
        });
        console.log(`[FB] 入金：交易已冻结 fbTxnId=${txnInfo.txnId}`);
      } catch (e) {
        console.warn('[FB] 入金：冻结失败（交易可能已结算或不支持冻结）:', e?.response?.data || e.message);
      }
    }

    // 步骤4：发送邮件（有 SDK token 则附链接，否则发纯通知）
    // Step 4: send email (attach a link if there's an SDK token, otherwise send a plain notification)
    let emailSent = false;
    if (txnInfo.userEmail) {
      await notify.sendTransactionEmail({ toEmail: txnInfo.userEmail, toName: txnInfo.userName, sdkToken, txnInfo });
      emailSent = true;
    } else {
      console.warn('[FB] 入金：无目标邮箱，跳过发送');
    }
    return { action: 'inbound_tr', trTxnId, trStatus, frozen, frozenAt, emailSent, emailTo: txnInfo.userEmail || null, sdkToken: sdkToken || null, sumsubApplicantId: sumsubApplicantId || null, txnInfo };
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
  const { applicant } = await applicantService.getOrCreateApplicant(txnInfo.userId, { env: envName });

  // ── 分支1（全自动）：已知受益人身份 + 对方 VASP，直接提交 TR，跳过 SDK ──
  // ── Branch 1 (fully automated): known beneficiary identity + counterparty VASP, submit TR directly, skip SDK ──
  const counterpartyProfile = await counterpartyProfileService.findProfile({
    applicantId       : applicant.id,
    counterpartyWallet: txnInfo.toWallet,
    env               : envName,
  });

  if (counterpartyProfile) {
    console.log(`[FB] 分支1（全自动）：已有受益人档案 (applicantId=${applicant.id})，直接提交 TR`);
    const result = await trService.submitTravelRuleAutomated(applicant, txnInfo, counterpartyProfile, envName);
    console.log(`[FB] 分支1 完成：applicantId=${applicant.id}`);

    // 登记待回传哈希条目：全自动提交此时已知 Sumsub KYT 记录 ID，只等链上交易完成
    // Register a pending hash sync entry: for the fully automated submission the Sumsub KYT record ID is already known at this point, just waiting for the on-chain transaction to complete
    try {
      trHashSync.registerPendingSync({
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
  const tokenData = await trService.initWebSDKToken(txnInfo.userId, txnInfo, envName);

  // 登记待回传哈希条目：分支2此时 Sumsub KYT 记录尚未生成（要等用户完成 WebSDK 后
  // Register a pending hash sync entry: in Branch 2 the Sumsub KYT record isn't generated yet at this point (only known after the user completes the WebSDK
  // Sumsub 推送 applicantKytTxnCreated Webhook 才知道），先传 kytTxnId=null 占位
  // and Sumsub pushes the applicantKytTxnCreated Webhook), so pass kytTxnId=null as a placeholder for now
  try {
    trHashSync.registerPendingSync({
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
    counterpartyCapture.registerPendingCapture({
      fbTxnId           : txnInfo.txnId,
      applicantId       : applicant.id,
      senderWallet      : txnInfo.fromWallet,
      counterpartyWallet: txnInfo.toWallet,
      currencyCode      : txnInfo.currencyCode,
      cryptoChain       : txnInfo.cryptoChain,
      env               : envName,
    });
  } catch (_) { /* 静默忽略 */ /* silently ignore */ }

  let emailSent = false;
  if (txnInfo.userEmail) {
    await notify.sendTransactionEmail({ toEmail: txnInfo.userEmail, toName: txnInfo.userName, sdkToken: tokenData.token, txnInfo });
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
