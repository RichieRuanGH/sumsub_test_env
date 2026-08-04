'use strict';
/**
 * Travel Rule 业务逻辑(出金分支1/2 + 入金 After Deposit)。纯 Sumsub API 封装,
 * 不含任何 Express/内存状态依赖,可被任意系统直接调用。
 *
 * Travel Rule business logic (outbound Branch 1/2 + inbound After Deposit). A pure Sumsub API
 * wrapper with no Express/in-memory-state dependency — directly callable by any system.
 */
const { resolveSumsub } = require('../_shared/resolve-sumsub');

class TravelRuleService {
  /**
   * @param {object} config
   * @param {object} config.sumsub - SumsubAuthService 实例,或 forEnvironments() 的 registry
   * @param {string} [config.trLevelName] - Travel Rule WebSDK level,默认 'travel-rule-sdk'
   * @param {number} [config.sdkTtlSecs]  - WebSDK token 默认 TTL(秒),默认 3600
   */
  constructor(config = {}) {
    this.sumsub = config.sumsub;
    this.trLevelName = config.trLevelName || 'travel-rule-sdk';
    this.sdkTtlSecs = config.sdkTtlSecs || 3600;
  }

  /** 格式化交易时间为 Sumsub 要求的 "YYYY-MM-DD HH:mm:ss+0000" 格式(UTC) */
  static formatTxnDate(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} `
      + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}+0000`;
  }

  /**
   * 分支1(全自动):已知发送方 + 受益人身份/VASP 时,直接提交完整 Travel Rule 数据,跳过 SDK。
   * Branch 1 (fully automated): submit the complete Travel Rule data directly, skipping the SDK,
   * when sender + counterparty identity/VASP are known.
   *
   * @param {object} applicant - Sumsub applicant 对象(含 .id, .type, .info)
   * @param {object} txnInfo - { txnId, fromWallet, toWallet, amount, currencyCode, cryptoChain }
   * @param {object} counterpartyProfile - { counterparty_type, counterparty_info, counterparty_vasp_internal_id }
   */
  async submitTravelRuleAutomated(applicant, txnInfo, counterpartyProfile, envName) {
    const body = {
      txnId: txnInfo.txnId,
      type: 'travelRule',
      applicant: {
        type: applicant.type,
        // Sumsub 官方字段是 fullName，不是 companyName（见 buildDirectoryIdentity() 的注释和
        // Sumsub "Submit Transaction" 文档核实记录）
        // Sumsub's official field is fullName, not companyName (see the comment on
        // buildDirectoryIdentity() and the verification against Sumsub's "Submit Transaction" docs)
        ...(applicant.type === 'company'
          ? { fullName: applicant.info?.fullName }
          : { firstName: applicant.info?.firstName, lastName: applicant.info?.lastName }),
        paymentMethod: { type: 'crypto', accountId: txnInfo.fromWallet },
      },
      counterparty: {
        type: counterpartyProfile.counterparty_type,
        ...(counterpartyProfile.counterparty_type === 'company'
          ? { fullName: counterpartyProfile.counterparty_info?.fullName }
          : { firstName: counterpartyProfile.counterparty_info?.firstName, lastName: counterpartyProfile.counterparty_info?.lastName }),
        paymentMethod: { type: 'crypto', accountId: txnInfo.toWallet },
        ...(counterpartyProfile.counterparty_vasp_internal_id
          ? { institutionInfo: { internalId: counterpartyProfile.counterparty_vasp_internal_id } }
          : {}),
      },
      info: {
        direction: 'out',
        amount: txnInfo.amount,
        currencyCode: txnInfo.currencyCode,
        currencyType: 'crypto',
        cryptoParams: { cryptoChain: txnInfo.cryptoChain || txnInfo.currencyCode },
        // 真实链上哈希（info.paymentTxnId，官方字段——不是顶层 txnId，那是我方内部交易 ID）。
        // 提交这一刻出金交易通常还没广播/确认，多数情况下这里为空；一旦已知（比如极快链），
        // 直接带上；未知的话由 tr-hash-sync-service.js 在链上确认完成后通过
        // updateTravelRuleHash() 事后补上。
        // Real on-chain hash (info.paymentTxnId, the official field — not the top-level txnId,
        // which is our own internal transaction ID). At submission time the outbound transaction
        // usually hasn't broadcast/confirmed yet, so this is empty in most cases; if already known
        // (e.g. a very fast chain), include it directly; otherwise tr-hash-sync-service.js fills it
        // in later via updateTravelRuleHash() once on-chain confirmation completes.
        ...(txnInfo.txHash ? { paymentTxnId: txnInfo.txHash } : {}),
      },
      txnDate: TravelRuleService.formatTxnDate(),
    };
    const result = await resolveSumsub(this.sumsub, envName).post(
      `/resources/applicants/${encodeURIComponent(applicant.id)}/kyt/txns/-/data`,
      body
    );
    console.log(`[TravelRuleModule] 出金分支1(全自动)提交成功: id=${result?.id || result?.txnId}`);
    return result;
  }

  /**
   * 分支2:生成 TR WebSDK Token,用于用户在前端页面完成 Travel Rule 确认。
   * Branch 2: generates a TR WebSDK Token for the user to complete Travel Rule confirmation on the frontend.
   */
  async initWebSDKToken(externalUserId, txnInfo, envName) {
    const body = {
      userId: externalUserId,
      ttlInSecs: txnInfo.ttlInSecs || this.sdkTtlSecs,
      levelName: txnInfo.levelName || this.trLevelName,
      txnInfo: {
        applicantWalletAddress: txnInfo.fromWallet,
        counterpartyWalletAddress: txnInfo.toWallet,
        amount: txnInfo.amount,
        currencyCode: txnInfo.currencyCode,
        direction: txnInfo.direction,
        txnId: txnInfo.txnId,
        // cryptoChain 为必填项（部分 Sumsub 账号对原生代币也要求非空），回退为 currencyCode 本身
        // cryptoChain is required (some Sumsub accounts demand non-empty even for native tokens); falls back to currencyCode itself
        cryptoChain: txnInfo.cryptoChain || txnInfo.currencyCode,
        // 真实链上哈希（同上，出金分支2场景下提交时通常还未知，已知才带上）
        // Real on-chain hash (same as above; usually unknown at submission time for outbound Branch 2, included only when already known)
        ...(txnInfo.txHash ? { paymentTxnId: txnInfo.txHash } : {}),
        ...(txnInfo.vasp ? txnInfo.vasp : {}),
      },
    };
    return resolveSumsub(this.sumsub, envName).post('/resources/tr/sdk/init', body);
  }

  /**
   * 查询是否已有匹配的入金 Travel Rule 记录(避免重复创建)。返回 { found: bool, txnId?, rawTxn? }
   * Checks whether a matching inbound Travel Rule record already exists. Returns { found, txnId?, rawTxn? }
   */
  async findInboundTxn(paymentTxnId, beneficiaryWallet, envName, options = {}) {
    const { counterpartyWallet, amount } = options;
    try {
      const parts = ['data.type=travelRule', 'data.info.direction=in'];
      if (paymentTxnId) {
        parts.push(`data.info.paymentTxnId=${encodeURIComponent(paymentTxnId)}`);
      } else {
        if (!beneficiaryWallet || !counterpartyWallet || amount == null) {
          console.warn('[TravelRuleModule] 入金查重:无 paymentTxnId 且钱包/金额信息不全,跳过查重(视为未找到)');
          return { found: false };
        }
        parts.push(`data.applicant.paymentMethod.accountId=${encodeURIComponent(beneficiaryWallet)}`);
        parts.push(`data.counterparty.paymentMethod.accountId=${encodeURIComponent(counterpartyWallet)}`);
        parts.push(`data.info.amount__gte=${amount - 1}`);
        parts.push(`data.info.amount__lte=${amount + 1}`);
      }

      const data = await resolveSumsub(this.sumsub, envName).get(
        `/resources/kyt/txns/query/-;${parts.join(';')}?order=-createdAt&limit=1`
      );
      const txns = data?.list?.items || data?.list || data?.items || data?.data || (Array.isArray(data) ? data : []);
      if (txns.length > 0) {
        const txn = txns[0];
        console.log(`[TravelRuleModule] 入金:找到已有 TR case: txnId=${txn.id}`);
        return { found: true, txnId: txn.id, rawTxn: txn };
      }
      return { found: false };
    } catch (e) {
      const status = e?.response?.status;
      if (status !== 404) console.warn(`[TravelRuleModule] findInboundTxn 查询失败 (HTTP ${status || 'N/A'}):`, e.message);
      return { found: false };
    }
  }

  /**
   * 灵活查询入金 Travel Rule 交易,供人工核对使用(与 findInboundTxn 的区别:后者供自动化查重
   * 调用,故意收紧参数要求以避免误判漏冻结;本方法只按调用方实际提供的过滤条件组合查询,不强制
   * 要求钱包+金额齐全,交由人工从返回的多条候选记录里自行判断,对应官方文档"Find specific TR
   * transactions"里描述的两步查询法:优先用 paymentTxnId 单独判定,否则按提供的其余字段组合查询)。
   * 返回原始 items 数组(而非单条 found 布尔值),供前端展示全部候选记录。
   *
   * Flexible inbound Travel Rule transaction lookup for manual/human review (unlike
   * findInboundTxn, which backs automated dedup and therefore deliberately requires strict
   * wallet+amount completeness to avoid a false match causing a missed freeze — this method
   * queries using whatever combination of filters the caller actually supplies, leaving the human
   * to judge among the returned candidates. Corresponds to the official "Find specific TR
   * transactions" doc's two-step approach: paymentTxnId alone when available, otherwise whatever
   * combination of the remaining fields is provided). Returns the raw items array (not a single
   * found boolean), for the frontend to display all candidates.
   */
  async queryInboundTxns(filters = {}, envName) {
    const {
      paymentTxnId, beneficiaryWallet, counterpartyWallet,
      currencyCode, cryptoChain, amountMin, amountMax,
      txnDateFrom, txnDateTo, limit,
    } = filters;

    const parts = ['data.type=travelRule', 'data.info.direction=in'];
    if (paymentTxnId) {
      // 链上交易哈希是最可靠的唯一标识,单独作为判定依据,不叠加其余条件
      // The on-chain tx hash is the most reliable unique identifier — used alone, without stacking other conditions
      parts.push(`data.info.paymentTxnId=${encodeURIComponent(paymentTxnId)}`);
    } else {
      if (beneficiaryWallet)  parts.push(`data.applicant.paymentMethod.accountId=${encodeURIComponent(beneficiaryWallet)}`);
      if (counterpartyWallet) parts.push(`data.counterparty.paymentMethod.accountId=${encodeURIComponent(counterpartyWallet)}`);
      if (currencyCode)       parts.push(`data.info.currencyCode=${encodeURIComponent(currencyCode)}`);
      if (cryptoChain)        parts.push(`data.info.cryptoParams.cryptoChain=${encodeURIComponent(cryptoChain)}`);
      if (amountMin != null)  parts.push(`data.info.amount__gte=${amountMin}`);
      if (amountMax != null)  parts.push(`data.info.amount__lte=${amountMax}`);
      if (txnDateFrom)        parts.push(`data.txnDate__gte=${encodeURIComponent(txnDateFrom)}`);
      if (txnDateTo)          parts.push(`data.txnDate__lte=${encodeURIComponent(txnDateTo)}`);
    }

    const safeLimit = Math.min(Math.max(parseInt(limit) || 20, 1), 100);
    const data = await resolveSumsub(this.sumsub, envName).get(
      `/resources/kyt/txns/query/-;${parts.join(';')}?order=-data.txnDate&limit=${safeLimit}`
    );
    const txns = data?.list?.items || data?.list || data?.items || data?.data || (Array.isArray(data) ? data : []);
    console.log(`[TravelRuleModule] 入金灵活查询: ${txns.length} 条候选记录`);
    return txns;
  }

  /**
   * 创建入金方向的 Travel Rule 交易("After Deposit" 直接 API 方式)。
   * Creates an inbound-direction Travel Rule transaction (the "After Deposit" direct API approach).
   *
   * @param {object} txnInfo
   * @param {object} [txnInfo.counterpartyDirectoryEntry] - 若发送方地址命中交易对手地址簿
   *   （travel_rule_counterparty_directory），调用方把命中的原始行传进来，本方法据此把完整对手方
   *   身份（姓名/公司名 + VASP internalId）一并提交，而不只是钱包地址——让入金 TR 记录尽量完整，
   *   不必等对方也走一遍 Sumsub 流程。未命中时保持原有行为（counterparty 只有 paymentMethod）。
   *   If the sender address matched an entry in the counterparty directory
   *   (travel_rule_counterparty_directory), the caller passes the matched raw row here, and this
   *   method submits the counterparty's full identity (name/company name + VASP internalId) along
   *   with it — instead of just the wallet address — making the inbound TR record as complete as
   *   possible without needing the other side to also go through a Sumsub flow. When there's no
   *   match, behavior is unchanged (counterparty carries only paymentMethod).
   */
  async createInboundTravelRule(txnInfo, envName) {
    const applicant = {
      externalUserId: txnInfo.userId,
      paymentMethod: { type: 'crypto', accountId: txnInfo.toWallet },
    };
    if (txnInfo.userName) applicant.fullName = txnInfo.userName;

    const counterparty = {
      ...(txnInfo.counterpartyDirectoryEntry
        ? TravelRuleService.buildDirectoryIdentity(txnInfo.counterpartyDirectoryEntry)
        : {}),
      paymentMethod: { type: 'crypto', accountId: txnInfo.fromWallet },
    };

    const body = {
      type: 'travelRule',
      info: {
        direction: 'in',
        // info.paymentTxnId 是官方文档定义的真实链上交易哈希字段（见
        // https://docs.sumsub.com/reference/submit-transaction-for-existing-applicant）——不是我方
        // 内部交易 ID(那个用顶层 txnId，本接口的 body 里没有顶层 txnId 字段)。只有能从 Fireblocks
        // webhook 的 data.txHash 里拿到真实哈希时才带这个字段；拿不到就整个不提交（不能拿
        // fbTxnId 之类的占位值冒充链上哈希），由调用方（fireblocks-transaction-service.js）登记
        // 待补全条目，等后续 transaction.status.updated(COMPLETED) 带来真实哈希后，通过
        // updateTravelRuleHash() 走 PATCH /resources/kyt/txns/{kytTxnId}/data/info 补齐。
        // info.paymentTxnId is the officially documented real on-chain transaction hash field (see
        // https://docs.sumsub.com/reference/submit-transaction-for-existing-applicant) — not our
        // own internal transaction ID (that uses the top-level txnId, which this endpoint's body
        // doesn't have). Only included when the real hash is already available from the
        // Fireblocks webhook's data.txHash; when unavailable, omitted entirely (never impersonate
        // the on-chain hash with a placeholder like fbTxnId), with the caller
        // (fireblocks-transaction-service.js) registering a pending-backfill entry so that once
        // transaction.status.updated (COMPLETED) later delivers the real hash,
        // updateTravelRuleHash() fills it in via PATCH /resources/kyt/txns/{kytTxnId}/data/info.
        ...(txnInfo.txHash ? { paymentTxnId: txnInfo.txHash } : {}),
        amount: txnInfo.amount,
        currencyCode: txnInfo.currencyCode,
        ...(txnInfo.cryptoChain ? { cryptoChain: txnInfo.cryptoChain } : {}),
      },
      applicant,
      counterparty,
    };

    const result = await resolveSumsub(this.sumsub, envName).post('/resources/kyt/txns', body);
    console.log(`[TravelRuleModule] 入金 TR 创建成功: id=${result.id || result.txnId}, status=${result.status}`);
    return result;
  }

  /**
   * 把地址簿/受益人档案一类的原始行（{counterparty_type, counterparty_info, vasp_internal_id}）
   * 翻译成 Sumsub travelRule 提交要求的身份字段。
   *
   * 官方字段名是 fullName，不是 companyName——已用 Sumsub 官方 "Submit Transaction" 文档的请求
   * 示例核实：`"fullName": "Jack Posek Ltd." // Required for all Travel Rule protocols`，company/
   * individual 两种类型都用同一个 fullName 字段存机构名。
   *
   * Translates a raw row from things like the counterparty directory / beneficiary profile
   * ({counterparty_type, counterparty_info, vasp_internal_id}) into the identity fields required by
   * a Sumsub travelRule submission.
   *
   * The official field name is fullName, not companyName — verified against Sumsub's official
   * "Submit Transaction" doc request example: `"fullName": "Jack Posek Ltd." // Required for all
   * Travel Rule protocols` — both company and individual types use the same fullName field to hold
   * the entity's name.
   */
  static buildDirectoryIdentity(entry) {
    const info = entry.counterparty_info || {};
    const identity = { type: entry.counterparty_type === 'company' ? 'company' : 'individual' };
    if (identity.type === 'company') {
      if (info.fullName)   identity.fullName   = info.fullName;
      if (info.fullNameEn) identity.fullNameEn = info.fullNameEn;
    } else {
      if (info.firstName)   identity.firstName   = info.firstName;
      if (info.lastName)    identity.lastName    = info.lastName;
      if (info.firstNameEn) identity.firstNameEn = info.firstNameEn;
      if (info.lastNameEn)  identity.lastNameEn  = info.lastNameEn;
    }
    if (entry.vasp_internal_id) identity.institutionInfo = { internalId: entry.vasp_internal_id };
    return identity;
  }

  /**
   * 入金 WebSDK Token("After Deposit" WebSDK 降级方案)。
   * Inbound WebSDK Token (the "After Deposit" WebSDK fallback approach).
   */
  async initInboundWebSDK(txnInfo, envName) {
    const body = {
      userId: txnInfo.userId,
      ttlInSecs: txnInfo.ttlInSecs || this.sdkTtlSecs,
      levelName: txnInfo.levelName || this.trLevelName,
      txnInfo: {
        direction: 'in',
        // 同 createInboundTravelRule()：只有真实链上哈希已知才带这个字段，未知就整个不提交，事后补 patch
        // Same as createInboundTravelRule(): only included when the real on-chain hash is known, omitted entirely otherwise, patched in later
        ...(txnInfo.txHash ? { paymentTxnId: txnInfo.txHash } : {}),
        applicantWalletAddress: txnInfo.toWallet,
        counterpartyWalletAddress: txnInfo.fromWallet,
        amount: txnInfo.amount,
        currencyCode: txnInfo.currencyCode,
        cryptoChain: txnInfo.cryptoChain || txnInfo.currencyCode,
      },
    };
    const result = await resolveSumsub(this.sumsub, envName).post('/resources/tr/sdk/init', body);
    console.log('[TravelRuleModule] 入金 WebSDK token 生成成功 (After Deposit 降级方案)');
    return result;
  }

  /**
   * 查询单条 KYT/Travel Rule 交易详情(用于对手方 VASP 主动发起的入金预检场景:
   * 收到 applicantKytTxnCreated 后需要取详情、读 needMasking、拿双方钱包地址)。
   * Queries a single KYT/Travel Rule transaction's details (used for the counterparty-VASP-initiated
   * inbound precheck scenario: after receiving applicantKytTxnCreated, fetch details, read
   * needMasking, and get both parties' wallet addresses).
   */
  async getKytTransaction(kytTxnId, envName) {
    return resolveSumsub(this.sumsub, envName).get(
      `/resources/kyt/txns/${encodeURIComponent(kytTxnId)}/one`
    );
  }

  /**
   * 查询 Applicant Action 详情(Unhosted Wallet 验证场景 Step 3):
   * 从 KYT 交易的 scoringResult.applicantActions[].applicantActionId 拿到 actionId 后调用,
   * 返回值里的 review.levelName 是生成 WebSDK 验证链接时必须传入的 level。
   * Queries Applicant Action details (Unhosted Wallet verification scenario Step 3): call this
   * with the actionId obtained from the KYT transaction's
   * scoringResult.applicantActions[].applicantActionId. The returned review.levelName is the level
   * required when generating the WebSDK verification link.
   */
  async getApplicantAction(actionId, envName) {
    return resolveSumsub(this.sumsub, envName).get(
      `/resources/applicantActions/${encodeURIComponent(actionId)}/one`
    );
  }

  /**
   * 生成外部 WebSDK 链接(Unhosted Wallet 验证场景 Step 3)。对应官方文档 "Unhosted wallet
   * verification" Step 2(Retrieve verification link)的请求体:
   * POST /resources/sdkIntegrations/levels/-/websdkLink,
   * body { levelName, externalActionId, ttlInSecs, userId }。
   *
   * 修正记录:此前实现把 levelName 放在 URL 路径里、body 只带 { ttlInSecs, externalUserId }，
   * 完全不传 externalActionId——已用真实沙盒账号核实两种写法都会返回 200 + url(Sumsub 对多余/
   * 缺失字段较宽松，不会因此报错)，但只有带 externalActionId 才能把生成的链接与该笔交易
   * 已存在的那个待处理 applicantAction 关联起来(而不是凭 levelName+userId 另起一个不相关的
   * 验证会话)，因此改为严格对齐官方文档的调用约定。
   *
   * Generates an external WebSDK link (Unhosted Wallet verification scenario Step 3). Matches the
   * request body from the official "Unhosted wallet verification" doc's Step 2 (Retrieve
   * verification link): POST /resources/sdkIntegrations/levels/-/websdkLink,
   * body { levelName, externalActionId, ttlInSecs, userId }.
   *
   * Fix note: the previous implementation put levelName in the URL path and sent only
   * { ttlInSecs, externalUserId } in the body, omitting externalActionId entirely — verified
   * against a real sandbox account that both shapes return 200 + a url (Sumsub is lenient about
   * extra/missing fields and won't error on this), but only including externalActionId ties the
   * generated link back to the transaction's specific pending applicantAction (rather than
   * starting an unrelated new verification session keyed only on levelName+userId), so this now
   * strictly follows the documented calling convention.
   *
   * @param {string} [externalActionId] - KYT 交易详情 scoringResult.applicantActions[0].externalActionId
   *   (KYT transaction detail's scoringResult.applicantActions[0].externalActionId)
   */
  async generateWebSDKLink({ levelName, externalUserId, externalActionId, ttlInSecs }, envName) {
    const result = await resolveSumsub(this.sumsub, envName).post(
      '/resources/sdkIntegrations/levels/-/websdkLink',
      {
        levelName,
        userId: externalUserId,
        ttlInSecs: ttlInSecs || this.sdkTtlSecs,
        ...(externalActionId ? { externalActionId } : {}),
      }
    );
    console.log(`[TravelRuleModule] WebSDK 链接已生成 (levelName=${levelName}, userId=${externalUserId}, externalActionId=${externalActionId || 'N/A'})`);
    return result;
  }

  /**
   * 生成通用外部 WebSDK 链接(Permalink)，供人工在管理面板里为任意已知 userId + level 组合手动生成、
   * 直接发给客户的分享链接(不需要嵌入 SDK 场景)。已用真实沙盒账号验证。
   *
   * 与上面的 generateWebSDKLink() 是同一个 Sumsub 端点的两种不同调用约定，故意不合并成一个函数：
   * 本方法对应官方 "Create permalink via API" 文档描述的通用调用方式——URL 用 "-" 通配符，
   * levelName/userId 都放在请求体里；generateWebSDKLink() 对应 Unhosted Wallet 验证场景已验证
   * 可用的调用方式——levelName 放在 URL 路径里、body 用 externalUserId。两者是否为 Sumsub 后端
   * 完全等价的两种写法尚未逐一验证，为避免影响已验证可用的 Unhosted Wallet 自动化流程，保留为
   * 两个独立方法而不是合并重构。
   *
   * Generates a generic external WebSDK link (Permalink), for staff to manually generate in the
   * admin panel for any known userId + level combination and send directly to the customer as a
   * shareable link (no SDK embedding needed). Verified against a real sandbox account.
   *
   * This and generateWebSDKLink() above are two different calling conventions for the same Sumsub
   * endpoint, deliberately not merged into one function: this method corresponds to the official
   * "Create permalink via API" doc's generic calling convention — the URL uses a "-" wildcard,
   * with levelName/userId both in the request body; generateWebSDKLink() corresponds to the
   * calling convention already verified working for the Unhosted Wallet verification scenario —
   * levelName in the URL path, externalUserId in the body. Whether these are fully equivalent on
   * Sumsub's backend hasn't been individually verified, so to avoid risking the already-verified
   * Unhosted Wallet automation flow, they're kept as two separate methods rather than merged.
   */
  async generateSdkPermalink({ levelName, userId, ttlInSecs }, envName) {
    const result = await resolveSumsub(this.sumsub, envName).post(
      '/resources/sdkIntegrations/levels/-/websdkLink',
      { levelName, userId, ttlInSecs: ttlInSecs || this.sdkTtlSecs }
    );
    console.log(`[TravelRuleModule] WebSDK Permalink 已生成 (levelName=${levelName}, userId=${userId})`);
    return result;
  }

  /**
   * 确认/拒绝钱包归属权(对手方 VASP 主动发起的入金预检场景 Step 3)。
   * needMasking=true 时必须先调用此接口确认归属,才能查看/核对受益人 PII 数据。
   * Confirms/denies wallet ownership (Step 3 of the counterparty-VASP-initiated inbound precheck
   * scenario). When needMasking=true, this must be called first before beneficiary PII data becomes
   * visible/comparable.
   * @param {string} kytTxnId
   * @param {boolean} confirmed - true=钱包属于我方(confirmed) / true = the wallet is ours (confirmed); false=不属于我方(unconfirmed) / false = not ours (unconfirmed)
   */
  async confirmWalletOwnership(kytTxnId, confirmed, envName) {
    const suffix = confirmed ? 'confirmed' : 'unconfirmed';
    const result = await resolveSumsub(this.sumsub, envName).post(
      `/resources/kyt/txns/${encodeURIComponent(kytTxnId)}/ownership/${suffix}`
    );
    console.log(`[TravelRuleModule] 钱包归属权已${confirmed ? '确认' : '拒绝'} (kytTxnId=${kytTxnId})`);
    return result;
  }

  /**
   * 交易链上确认完成后,将区块链交易哈希回传/补全到对应的 Sumsub Travel Rule 记录
   * （官方 "Patch Transaction with Chain TxID" API，出金/入金均可用）。
   *
   * 之前的实现用的是 PATCH .../data + body { txnHash }，在沙盒账号上一直返回 404，
   * 曾误判为"账号侧需要 Sumsub 客户成功团队单独启用"（见项目文档历史记录）——
   * 实际是路径和字段名都不对：官方字段是 info.paymentTxnId（与创建 TR 记录时同一个字段，
   * 见 submitTravelRuleAutomated()/createInboundTravelRule() 里的用法），对应端点是
   * PATCH .../data/info，不是 PATCH .../data。修正后与项目里另一处一直工作正常的手工补全
   * 端点（tr-routes.js 的 `PATCH /api/tr/txns/:txnId/hash`）保持一致。
   *
   * After a transaction is confirmed on-chain, writes the blockchain tx hash back / fills it in on
   * the corresponding Sumsub Travel Rule record (the official "Patch Transaction with Chain TxID"
   * API, usable for both outbound and inbound).
   *
   * The previous implementation used PATCH .../data + body { txnHash }, which always returned 404
   * on the sandbox account — previously misdiagnosed as "needs Sumsub customer success to enable
   * on the account side" (see the project docs' history). The actual issue was both the path and
   * field name being wrong: the official field is info.paymentTxnId (the same field used when
   * creating the TR record, see its usage in submitTravelRuleAutomated()/createInboundTravelRule()),
   * and the corresponding endpoint is PATCH .../data/info, not PATCH .../data. Fixed to match the
   * project's other manual backfill endpoint (tr-routes.js's `PATCH /api/tr/txns/:txnId/hash`),
   * which has always worked correctly.
   *
   * @param {string} kytTxnId - Sumsub 分配的 KYT/TR 记录 ID(不是 Fireblocks 交易 ID)
   * @param {string} txnHash  - 链上交易哈希（写入 Sumsub 时对应 info.paymentTxnId 字段）
   */
  async updateTravelRuleHash(kytTxnId, txnHash, envName) {
    const result = await resolveSumsub(this.sumsub, envName).patch(
      `/resources/kyt/txns/${encodeURIComponent(kytTxnId)}/data/info`,
      { paymentTxnId: txnHash }
    );
    console.log(`[TravelRuleModule] 已回传链上交易哈希 (kytTxnId=${kytTxnId}, paymentTxnId=${txnHash})`);
    return result;
  }

  /**
   * 人工审批/拒绝一笔 KYT/Travel Rule 交易(合规人员通过后台直接调用 API 处理 onHold 交易,
   * 不必经由 Sumsub Dashboard)。对应官方文档 "Approve and reject transaction":
   * POST /resources/kyt/txns/{txnId}/review/status/completed, body { reviewAnswer: 'GREEN'|'RED' }。
   *
   * Manually approves/rejects a KYT/Travel Rule transaction (lets compliance staff act on an
   * onHold transaction directly via API, without going through the Sumsub Dashboard).
   * Corresponds to the official "Approve and reject transaction" doc:
   * POST /resources/kyt/txns/{txnId}/review/status/completed, body { reviewAnswer: 'GREEN'|'RED' }.
   *
   * @param {string} kytTxnId
   * @param {'GREEN'|'RED'} reviewAnswer - GREEN = 同意/approve, RED = 拒绝/reject
   */
  async reviewKytTransaction(kytTxnId, reviewAnswer, envName) {
    const result = await resolveSumsub(this.sumsub, envName).post(
      `/resources/kyt/txns/${encodeURIComponent(kytTxnId)}/review/status/completed`,
      { reviewAnswer }
    );
    console.log(`[TravelRuleModule] KYT 交易审核结果已提交 (kytTxnId=${kytTxnId}, reviewAnswer=${reviewAnswer})`);
    return result;
  }
}

module.exports = { TravelRuleService };
