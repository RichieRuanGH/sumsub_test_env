'use strict';
/**
 * Travel Rule 业务逻辑(出金分支1/2 + 入金 After Deposit)。纯 Sumsub API 封装,
 * 不含任何 Express/内存状态依赖,可被任意系统直接调用。
 *
 * Travel Rule business logic (outbound Branch 1/2 + inbound After Deposit). A pure Sumsub API
 * wrapper with no Express/in-memory-state dependency — directly callable by any system.
 */
const { resolveSumsub } = require('../_shared/resolve-sumsub');
const { resolveAsset } = require('../_shared/asset-resolver');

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
   * @param {object} counterpartyProfile - { counterparty_type, counterparty_info, counterparty_vasp_internal_id, counterparty_external_user_id }
   */
  async submitTravelRuleAutomated(applicant, txnInfo, counterpartyProfile, envName) {
    // 内部 txnInfo 里的 currencyCode/cryptoChain 是 Fireblocks assetId（如 USDT_ERC20），发给 Sumsub
    // 前转换成通用币种代码 + 链（USDT + ETH）；未注入转换器时原样返回
    // currencyCode/cryptoChain in the internal txnInfo are Fireblocks assetIds (e.g. USDT_ERC20);
    // converted to the generic currency code + chain (USDT + ETH) before going to Sumsub; returned unchanged when no converter is injected
    const asset = resolveAsset(txnInfo.currencyCode, txnInfo.cryptoChain);
    // cryptoChain 为必填项（部分 Sumsub 账号对原生代币也要求非空），转换后仍为空时沿用既有约定回退为币种本身
    // cryptoChain is required (some Sumsub accounts demand non-empty even for native tokens); when still empty after conversion, falls back to the currency itself per the existing convention
    const cryptoChain = asset.cryptoChain || asset.currencyCode;
    const body = {
      txnId: txnInfo.txnId,
      type: 'travelRule',
      // 本公司客户配置了 sourceKey 才带（调用方解析后放进 txnInfo.sourceKey），否则不提交这个参数
      // Only sent when the company client has a sourceKey configured (resolved by the caller into
      // txnInfo.sourceKey); the parameter is omitted otherwise
      ...(txnInfo.sourceKey ? { sourceKey: txnInfo.sourceKey } : {}),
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
        // 对手方在我方系统内的用户标识（Sumsub 官方 counterparty.externalUserId，个人/公司通用）——
        // 来自交易对手地址簿的选填字段 external_user_id，没填就不带这个 key
        // The counterparty's user id in our system (Sumsub's official counterparty.externalUserId,
        // same field for individual and company) — from the counterparty directory's optional
        // external_user_id; omitted when not filled in
        ...(counterpartyProfile.counterparty_external_user_id
          ? { externalUserId: counterpartyProfile.counterparty_external_user_id }
          : {}),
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
        currencyCode: asset.currencyCode,
        currencyType: 'crypto',
        cryptoParams: { cryptoChain },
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
    // 内部 txnInfo 里的 currencyCode/cryptoChain 是 Fireblocks assetId（如 USDT_ERC20），发给 Sumsub
    // 前转换成通用币种代码 + 链（USDT + ETH）；未注入转换器时原样返回
    // currencyCode/cryptoChain in the internal txnInfo are Fireblocks assetIds (e.g. USDT_ERC20);
    // converted to the generic currency code + chain (USDT + ETH) before going to Sumsub; returned unchanged when no converter is injected
    const asset = resolveAsset(txnInfo.currencyCode, txnInfo.cryptoChain);
    // cryptoChain 为必填项（部分 Sumsub 账号对原生代币也要求非空），转换后仍为空时沿用既有约定回退为币种本身
    // cryptoChain is required (some Sumsub accounts demand non-empty even for native tokens); when still empty after conversion, falls back to the currency itself per the existing convention
    const cryptoChain = asset.cryptoChain || asset.currencyCode;
    const body = {
      userId: externalUserId,
      ttlInSecs: txnInfo.ttlInSecs || this.sdkTtlSecs,
      levelName: txnInfo.levelName || this.trLevelName,
      txnInfo: {
        applicantWalletAddress: txnInfo.fromWallet,
        counterpartyWalletAddress: txnInfo.toWallet,
        amount: txnInfo.amount,
        currencyCode: asset.currencyCode,
        direction: txnInfo.direction,
        txnId: txnInfo.txnId,
        // cryptoChain 为必填项（部分 Sumsub 账号对原生代币也要求非空），回退为 currencyCode 本身
        // cryptoChain is required (some Sumsub accounts demand non-empty even for native tokens); falls back to currencyCode itself
        cryptoChain,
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
      // 过滤条件同样转换成通用代码（Sumsub 里存的就是转换后的值）
      // Filters are converted to the generic codes too (that's what Sumsub stores)
      const assetFilter = (currencyCode || cryptoChain) ? resolveAsset(currencyCode, cryptoChain) : {};
      if (currencyCode)       parts.push(`data.info.currencyCode=${encodeURIComponent(assetFilter.currencyCode)}`);
      if (cryptoChain)        parts.push(`data.info.cryptoParams.cryptoChain=${encodeURIComponent(assetFilter.cryptoChain)}`);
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
   * 2026-08-08 修复：此前端点/请求体与官方文档不符（用的是 v2.2 就已被判定为错误、v2.3 出金分支1
   * 已废弃替换掉的裸端点 `POST /resources/kyt/txns` + 扁平请求体），在真实沙盒账号上稳定返回
   * 404——不是账号权限/规则包问题（这一点此前误判过，用户指出"规则包已装且以前成功过"后重新核实）。
   * 已按官方文档 https://docs.sumsub.com/docs/after-deposit-create-incoming-data-exchange 的
   * Step 4 请求示例改为 applicant 维度端点 + 正确请求体结构，与出金分支1 submitTravelRuleAutomated()
   * 现在保持同一套模式（该端点本来就是出金/入金共用的同一个 Submit Transaction 接口，只是
   * info.direction 不同）。
   * Fixed 2026-08-08: the endpoint/body previously didn't match the official docs (using the bare
   * `POST /resources/kyt/txns` + flat body — the same shape already judged wrong and deprecated for
   * outbound Branch 1 back in v2.3), which reliably 404s on the real sandbox account — not an
   * account-permission/rule-pack issue (a prior misdiagnosis, corrected after the user pointed out
   * "the rule pack is installed and this used to work"). Now matches the official docs' Step 4
   * request example at
   * https://docs.sumsub.com/docs/after-deposit-create-incoming-data-exchange, using the
   * applicant-scoped endpoint + correct body shape, aligning with outbound Branch 1's
   * submitTravelRuleAutomated() (this is in fact the same Submit Transaction endpoint shared by
   * outbound/inbound, differing only in info.direction).
   *
   * @param {object} applicant - 已解析/创建好的 Sumsub applicant 对象（含 .id, .type, .info），
   *   由调用方通过 applicantService.getOrCreateApplicant(txnInfo.userId, {env}) 取得——本方法不再
   *   自行创建 applicant，只负责提交交易，与 submitTravelRuleAutomated(applicant, ...) 的分工方式一致
   *   Already resolved/created Sumsub applicant object (with .id, .type, .info), obtained by the
   *   caller via applicantService.getOrCreateApplicant(txnInfo.userId, {env}) — this method no
   *   longer creates the applicant itself, only submits the transaction, matching the same division
   *   of labor as submitTravelRuleAutomated(applicant, ...)
   * @param {object} txnInfo
   * @param {string} txnInfo.txHash - 链上交易哈希，映射为 info.paymentTxnId。官方文档明确这是
   *   After Deposit 场景的必填字段（否则 Sumsub 无法关联链上交易记录），缺失时本方法直接抛出，
   *   调用方（fireblocks-transaction-service.js）据此降级为 WebSDK 方式（不需要已知哈希）
   *   The on-chain transaction hash, mapped to info.paymentTxnId. The official docs state this is
   *   required for the After Deposit scenario (otherwise Sumsub can't correlate the on-chain
   *   record); when missing, this method throws directly, and the caller
   *   (fireblocks-transaction-service.js) falls back to the WebSDK approach (which doesn't require
   *   a known hash) based on that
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
  async createInboundTravelRule(applicant, txnInfo, envName) {
    // 内部 txnInfo 里的 currencyCode/cryptoChain 是 Fireblocks assetId（如 USDT_ERC20），发给 Sumsub
    // 前转换成通用币种代码 + 链（USDT + ETH）；未注入转换器时原样返回
    // currencyCode/cryptoChain in the internal txnInfo are Fireblocks assetIds (e.g. USDT_ERC20);
    // converted to the generic currency code + chain (USDT + ETH) before going to Sumsub; returned unchanged when no converter is injected
    const asset = resolveAsset(txnInfo.currencyCode, txnInfo.cryptoChain);
    // cryptoChain 为必填项（部分 Sumsub 账号对原生代币也要求非空），转换后仍为空时沿用既有约定回退为币种本身
    // cryptoChain is required (some Sumsub accounts demand non-empty even for native tokens); when still empty after conversion, falls back to the currency itself per the existing convention
    const cryptoChain = asset.cryptoChain || asset.currencyCode;
    if (!txnInfo.txHash) {
      throw new Error('txnInfo.txHash (on-chain tx hash -> info.paymentTxnId) is required for the After Deposit direct API — Sumsub cannot correlate the on-chain record without it');
    }

    const applicantBody = {
      type: applicant.type,
      externalUserId: txnInfo.userId,
      // 官方示例个人类型带 firstName/lastName，企业带 fullName——但这两个字段官方"必填字段"表里
      // 并未列出（只列了 externalUserId + paymentMethod.accountId），本方法收集不到这些身份细节时
      // 直接省略，不用占位值伪造；若 applicant 记录上已有这些信息（如此前走过 KYC）则一并带上，
      // 让提交尽量完整。
      // The official sample includes firstName/lastName for individual type, fullName for company
      // — but neither is listed in the official "required fields" table (only externalUserId +
      // paymentMethod.accountId are). This method omits them outright when unavailable rather than
      // faking a placeholder; when the applicant record already has this info on file (e.g. from a
      // prior KYC pass), it's included to make the submission as complete as possible.
      //
      // 修复：公司类型 applicant 的名字 Sumsub 实际存在 info.companyInfo.companyName（已确认/可编辑
      // 信息，优先）或 fixedInfo.companyInfo.companyName（创建时提交的不可变信息，兜底）——与
      // company-client-service.js 的 extractCompanyInfoFromApplicant() 同一取值逻辑——而不是
      // applicant.info.fullName（该字段公司类型 applicant 上根本不存在）。此前误读这个字段导致永远
      // 取不到值，又额外退回 txnInfo.userName 兜底——但那其实是 Fireblocks webhook 里
      // source/destination 一端的展示名（入金时是外部发送方一侧），与我方 applicant 身份无关，曾把
      // Fireblocks 对未知外部来源的占位名（如 "External"）误当成我方已登记客户的名字提交给 Sumsub。
      // 已去掉这个不相关的兜底，与下面 individual 分支（同样没有 userName 兜底）保持一致。
      // Fixed: a company-type applicant's name actually lives at Sumsub under
      // info.companyInfo.companyName (confirmed/editable info, preferred) or
      // fixedInfo.companyInfo.companyName (immutable info submitted at creation time, fallback) —
      // the same lookup logic as company-client-service.js's extractCompanyInfoFromApplicant() —
      // not applicant.info.fullName (a field that simply doesn't exist on company-type applicants).
      // Misreading that field meant it never resolved, so it fell back further to txnInfo.userName —
      // but that's actually the display name of whichever side (source/destination) the Fireblocks
      // webhook carried (the external sender's side, for inbound) and has nothing to do with our own
      // applicant's identity — it could end up submitting Fireblocks' placeholder label for an
      // unrecognized external source (e.g. "External") to Sumsub as if it were our registered
      // client's name. That unrelated fallback has been removed, now consistent with the individual
      // branch below (which never had a userName fallback either).
      ...(applicant.type === 'company'
        ? (() => {
            const companyName = applicant.info?.companyInfo?.companyName || applicant.fixedInfo?.companyInfo?.companyName;
            return companyName ? { fullName: companyName } : {};
          })()
        : {
            ...(applicant.info?.firstName ? { firstName: applicant.info.firstName } : {}),
            ...(applicant.info?.lastName  ? { lastName: applicant.info.lastName }   : {}),
          }),
      paymentMethod: { type: 'crypto', accountId: txnInfo.toWallet },
    };

    const counterparty = {
      ...(txnInfo.counterpartyDirectoryEntry
        ? TravelRuleService.buildDirectoryIdentity(txnInfo.counterpartyDirectoryEntry)
        : {}),
      paymentMethod: { type: 'crypto', accountId: txnInfo.fromWallet },
    };

    const body = {
      // 顶层 txnId：我方内部交易 ID(fbTxnId)，与出金分支1 submitTravelRuleAutomated() 的用法一致。
      // 同一 applicantId 下可能有多笔入金并发走本方法（同一用户短时间内两笔入金），这是后续
      // applicantKytTxnCreated webhook 消歧、准确关联回正确的 Fireblocks 交易的唯一可靠字段，
      // 见 tr-hash-sync-service.js / freeze-coordinator-service.js 的消歧逻辑。
      // Top-level txnId: our own internal transaction ID (fbTxnId), same convention as outbound
      // Branch 1's submitTravelRuleAutomated(). Multiple inbound deposits may go through this method
      // concurrently under the same applicantId (the same user with two deposits in flight at once)
      // — this is the only reliable field for the later applicantKytTxnCreated webhook to
      // disambiguate and correctly bind back to the right Fireblocks transaction, see the
      // disambiguation logic in tr-hash-sync-service.js / freeze-coordinator-service.js.
      txnId: txnInfo.txnId,
      type: 'travelRule',
      // 同 submitTravelRuleAutomated()：仅本公司客户配置了 sourceKey 时才带
      // Same as submitTravelRuleAutomated(): only sent when the company client has a sourceKey
      ...(txnInfo.sourceKey ? { sourceKey: txnInfo.sourceKey } : {}),
      applicant: applicantBody,
      counterparty,
      info: {
        direction: 'in',
        amount: txnInfo.amount,
        currencyCode: asset.currencyCode,
        // 官方文档明确 Travel Rule 必填字段，此前的实现遗漏了这个字段
        // Explicitly required by the official docs for Travel Rule; the previous implementation omitted it
        currencyType: 'crypto',
        // info.paymentTxnId 是官方文档定义的真实链上交易哈希字段（见
        // https://docs.sumsub.com/docs/after-deposit-create-incoming-data-exchange）——不是我方
        // 内部交易 ID(那个用顶层 txnId 表示)，且是 After Deposit 场景的必填字段（构造函数入口已校验非空）。
        // info.paymentTxnId is the officially documented real on-chain transaction hash field (see
        // https://docs.sumsub.com/docs/after-deposit-create-incoming-data-exchange) — not our own
        // internal transaction ID (that's the top-level txnId), and is required for the After
        // Deposit scenario (validated non-empty at the top of this method).
        paymentTxnId: txnInfo.txHash,
        // 此前 cryptoChain 直接平铺在 info 下，官方文档要求嵌套在 cryptoParams 里（与出金分支1
        // submitTravelRuleAutomated() 的写法一致）——这也是导致此前请求体不符合官方格式的原因之一。
        // cryptoChain was previously flattened directly under info; the official docs require it
        // nested under cryptoParams (matching how outbound Branch 1's submitTravelRuleAutomated()
        // already does it) — this was one of the reasons the previous body didn't match the
        // official format.
        cryptoParams: {
          cryptoChain,
          ...(txnInfo.contractAddress ? { contractAddress: txnInfo.contractAddress } : {}),
        },
      },
      // 此前完全缺失，官方示例里是顶层字段（与出金分支1 submitTravelRuleAutomated() 一致）
      // Previously missing entirely; a top-level field per the official example (matching outbound
      // Branch 1's submitTravelRuleAutomated())
      txnDate: TravelRuleService.formatTxnDate(),
    };

    // applicant 维度端点，与出金分支1 完全同一个 Submit Transaction 接口（POST
    // /resources/applicants/{applicantId}/kyt/txns/-/data），此前用的是已废弃的裸端点
    // `/resources/kyt/txns`（无 applicantId），是导致 404 的直接原因。
    // 注意：官方文档 curl 示例里的请求头写的是 Content-Type: application/x-ndjson，但真实沙盒
    // 账号实测传这个值会返回 415 Unsupported Media Type——改回默认的 application/json（不传
    // contentType 选项）才真正提交成功（已用真实交易验证，返回 200 + onHold 状态）。保留这条记录
    // 是因为如果以后遇到同样的 415，不要想当然按文档抄 ndjson，这条路已经验证走不通。
    // The applicant-scoped endpoint, the exact same Submit Transaction API as outbound Branch 1
    // (POST /resources/applicants/{applicantId}/kyt/txns/-/data) — the previous code used the
    // deprecated bare endpoint `/resources/kyt/txns` (no applicantId), which was the direct cause
    // of the 404.
    // Note: the official docs' curl example specifies Content-Type: application/x-ndjson, but a
    // live sandbox test confirmed that value returns 415 Unsupported Media Type — reverting to the
    // default application/json (omitting the contentType option) is what actually succeeds (verified
    // with a real transaction, returned 200 + onHold status). Keeping this note so that if the same
    // 415 shows up again in the future, nobody blindly copies ndjson from the docs again — that path
    // has already been tried and confirmed not to work.
    const result = await resolveSumsub(this.sumsub, envName).post(
      `/resources/applicants/${encodeURIComponent(applicant.id)}/kyt/txns/-/data`,
      body
    );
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
    // 对手方在我方系统内的用户标识（Sumsub 官方 counterparty.externalUserId，个人/公司通用）——
    // 地址簿选填字段，没填就不带这个 key
    // The counterparty's user id in our system (Sumsub's official counterparty.externalUserId, same
    // field for individual and company) — an optional directory field; omitted when not filled in
    if (entry.external_user_id) identity.externalUserId = entry.external_user_id;
    if (entry.vasp_internal_id) identity.institutionInfo = { internalId: entry.vasp_internal_id };
    return identity;
  }

  /**
   * 入金 WebSDK Token("After Deposit" WebSDK 降级方案)。
   * Inbound WebSDK Token (the "After Deposit" WebSDK fallback approach).
   */
  async initInboundWebSDK(txnInfo, envName) {
    // 内部 txnInfo 里的 currencyCode/cryptoChain 是 Fireblocks assetId（如 USDT_ERC20），发给 Sumsub
    // 前转换成通用币种代码 + 链（USDT + ETH）；未注入转换器时原样返回
    // currencyCode/cryptoChain in the internal txnInfo are Fireblocks assetIds (e.g. USDT_ERC20);
    // converted to the generic currency code + chain (USDT + ETH) before going to Sumsub; returned unchanged when no converter is injected
    const asset = resolveAsset(txnInfo.currencyCode, txnInfo.cryptoChain);
    // cryptoChain 为必填项（部分 Sumsub 账号对原生代币也要求非空），转换后仍为空时沿用既有约定回退为币种本身
    // cryptoChain is required (some Sumsub accounts demand non-empty even for native tokens); when still empty after conversion, falls back to the currency itself per the existing convention
    const cryptoChain = asset.cryptoChain || asset.currencyCode;
    const body = {
      userId: txnInfo.userId,
      ttlInSecs: txnInfo.ttlInSecs || this.sdkTtlSecs,
      levelName: txnInfo.levelName || this.trLevelName,
      txnInfo: {
        direction: 'in',
        // 与出金分支2 initWebSDKToken() 一致，带上我方内部 txnId（fbTxnId），使 Sumsub 把它记在
        // 生成的 KYT 记录的 data.txnId 上。这是后续 applicantKytTxnCreated webhook 到达、需要在
        // 同一 applicantId 下多笔并发入金间消歧时唯一可靠的关联字段——此前入金 WebSDK 路径未提交
        // 该字段，导致同一用户短时间内两笔入金都走 WebSDK 时，只能靠 applicantId 兜底猜测，猜错了
        // 就会把审核通过事件解绑到错误的一笔上（见 tr-hash-sync-service.js/freeze-coordinator-service.js
        // 的消歧逻辑）。
        // Consistent with outbound Branch 2's initWebSDKToken() — carries our own internal txnId
        // (fbTxnId) so Sumsub records it on the created KYT record's data.txnId. This is the only
        // reliable correlation field once the applicantKytTxnCreated webhook later arrives and needs
        // to disambiguate between multiple concurrent inbound deposits under the same applicantId —
        // previously the inbound WebSDK path never submitted this field, so when the same user had
        // two deposits in flight at once, resolution fell back to guessing by applicantId alone, and
        // a wrong guess would unfreeze/bind the wrong transaction (see the disambiguation logic in
        // tr-hash-sync-service.js / freeze-coordinator-service.js).
        txnId: txnInfo.txnId,
        // 同 createInboundTravelRule()：只有真实链上哈希已知才带这个字段，未知就整个不提交，事后补 patch
        // Same as createInboundTravelRule(): only included when the real on-chain hash is known, omitted entirely otherwise, patched in later
        ...(txnInfo.txHash ? { paymentTxnId: txnInfo.txHash } : {}),
        applicantWalletAddress: txnInfo.toWallet,
        counterpartyWalletAddress: txnInfo.fromWallet,
        amount: txnInfo.amount,
        currencyCode: asset.currencyCode,
        cryptoChain,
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
   * 把本方钱包地址批量导入 Sumsub 的 Wallet Address Book（官方 "Import Wallet Addresses" API），
   * 让其它 VASP 对同一个网络发起入站 Travel Rule 请求时，Sumsub 能自动识别这个地址属于本 VASP，
   * 是"完整自动化 VASP 归属"官方推荐流程的第一步（第二步是 Add Payment Method，即
   * linkWalletToApplicant()，两者配合才能让 Sumsub"按 payment method 自动匹配对应 applicant"）。
   * 这个接口是 VASP 账户级别的，不挂在任何 applicant 下，单次最多提交 10,000 条。
   *
   * @param {Array<{walletAddress?: string, walletAddressHash?: string, asset: string, chain?: string}>} entries
   *
   * Batch-imports this VASP's own wallet addresses into Sumsub's Wallet Address Book (the official
   * "Import Wallet Addresses" API), so that when another VASP initiates an inbound Travel Rule
   * request over the same address, Sumsub can automatically recognize it as belonging to this VASP —
   * the first step of the official "fully automated VASP attribution" flow (the second step is Add
   * Payment Method, i.e. linkWalletToApplicant() — together they let Sumsub "automatically search for
   * the correspondent applicant by payment method"). This endpoint is VASP-account-scoped, not tied
   * to any applicant, and accepts up to 10,000 entries per call.
   */
  async importWalletAddresses(entries, envName) {
    // asset/chain 可能是 Fireblocks assetId，导入前转成通用币种代码 + 链（未注入转换器时原样）
    // asset/chain may be a Fireblocks assetId; converted to the generic currency code + chain before import (unchanged when no converter is injected)
    const converted = (Array.isArray(entries) ? entries : []).map((e) => {
      if (!e || (!e.asset && !e.chain)) return e;
      const r = resolveAsset(e.asset, e.chain);
      return { ...e, asset: r.currencyCode, chain: r.cryptoChain ?? e.chain };
    });
    const result = await resolveSumsub(this.sumsub, envName).post(
      '/resources/kyt/walletAddress/import',
      converted
    );
    console.log(`[TravelRuleModule] Wallet Address Book 已导入 ${entries.length} 条`);
    return result;
  }

  /**
   * 查询某个钱包地址是否已经登记在 Wallet Address Book 里（官方 "Get Wallet Address Record"
   * API），供导入前判重用。按钱包地址（或其哈希）本身查询；官方文档给的响应示例只列了
   * walletAddressHash/walletAddress/createdAt/source 四个字段，但实测（沙箱）命中时的真实响应
   * 还带有 asset/chain/vaspIdOwner/dataOwnerClientId，可以据此做"地址+资产+链"的复合判重，
   * 不止是"这个地址存在与否"。未命中时返回 HTTP 200 + 空字符串 body（不是 4xx 错误，也不是
   * JSON 对象），调用方按这个实际行为处理，不要照搬文档里"查询失败返回 400"的示例。
   *
   * Looks up whether a wallet address is already registered in the Wallet Address Book (the official
   * "Get Wallet Address Record" API), for dedup-before-import. Keyed on the wallet address (or its
   * hash). The official docs' example response only lists walletAddressHash/walletAddress/
   * createdAt/source, but real sandbox testing showed a hit's actual response also carries
   * asset/chain/vaspIdOwner/dataOwnerClientId — enough for an (address, asset, chain) composite dedup
   * check, not just "does this address exist." A miss returns HTTP 200 with an empty string body (not
   * a 4xx error, not a JSON object) — callers should handle this actual behavior rather than the
   * docs' "a failed lookup returns 400" example.
   */
  async getWalletAddressRecord(value, envName) {
    return resolveSumsub(this.sumsub, envName).get(
      `/resources/api/tr/walletAddress?value=${encodeURIComponent(value)}`
    );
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
