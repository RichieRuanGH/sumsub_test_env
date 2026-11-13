'use strict';
/**
 * 本公司客户管理业务逻辑（出金 Travel Rule 自动化场景1，步骤1-3）。
 * Company client management business logic (outbound Travel Rule automation scenario 1, steps 1-3).
 *
 * 步骤1/2：手动录入 KYB 详情 → 调 Sumsub 创建 applicant（企业类型）→ 记录回传的 applicantId。
 * 步骤3：手动"添加 payment"——支持 Sumsub Add Payment Method 全部 5 种类型
 *        （cryptoWallet/bankCard/bankAccount/eWallet/other，见 buildSumsubPaymentData()），
 *        同时调用 Sumsub POST /resources/applicants/{id}/payments 把该支付方式关联到客户的 applicant。
 *
 * Step 1/2: manually enter KYB details → call Sumsub to create a (company-type) applicant → record
 * the returned applicantId.
 * Step 3: manually "add payment" — supports all 5 Sumsub Add Payment Method types
 * (cryptoWallet/bankCard/bankAccount/eWallet/other, see buildSumsubPaymentData()), and also calls
 * Sumsub POST /resources/applicants/{id}/payments to link that payment method to the client's applicant.
 */
const applicantService     = require('./applicant-service');
const walletService         = require('./wallet-address-service');
const companyClientPersist  = require('./company-client-persistence-service');
const vaultAddressService   = require('./fireblocks-vault-address-service');
const notify                 = require('./notification-service');
const config                 = require('../config');
const trService              = require('./travel-rule-service');
const { resolveAsset } = require('../../modules/src/_shared/asset-resolver');

/**
 * 校验各支付方式类型的必填字段（依 https://docs.sumsub.com/reference/add-payment-method 的
 * 请求示例推断；accountIdentifier 统一由 address 参数承载）。
 * Validates the required fields per payment method type (inferred from the request examples at
 * https://docs.sumsub.com/reference/add-payment-method; accountIdentifier is uniformly carried by
 * the address parameter).
 */
function validatePaymentFields(paymentType, { vaultAccountId, address, currencyCode, cryptoChain, fullName, validUntil, subType }) {
  switch (paymentType) {
    case 'cryptoWallet':
      // cryptoWallet 允许只登记 vaultAccountId、暂不提供地址（自动化匹配专用绑定，不调用 Sumsub）；
      // 一旦提供 address 则必须同时提供 cryptoChain/currencyCode，才能正常关联 Sumsub payment
      // cryptoWallet allows registering only a vaultAccountId with no address yet (an
      // automation-matching-only binding, doesn't call Sumsub); once an address is provided,
      // cryptoChain/currencyCode must also be provided for the Sumsub payment link to succeed
      if (!vaultAccountId && !address) throw new Error('vaultAccountId or address is required for cryptoWallet');
      if (address && (!cryptoChain || !currencyCode)) throw new Error('cryptoChain and currencyCode are required when providing an address for cryptoWallet');
      break;
    case 'bankCard':
      if (!address)    throw new Error('accountIdentifier (address) is required for bankCard');
      if (!fullName)   throw new Error('fullName is required for bankCard');
      if (!validUntil) throw new Error('validUntil is required for bankCard');
      break;
    case 'bankAccount':
      if (!address)  throw new Error('accountIdentifier (address) is required for bankAccount');
      if (!fullName) throw new Error('fullName is required for bankAccount');
      break;
    case 'eWallet':
      if (!address) throw new Error('accountIdentifier (address) is required for eWallet');
      if (!subType) throw new Error('subType is required for eWallet');
      break;
    case 'other':
      // 官方文档示例未列出 subType，但实测 Sumsub 沙盒账号明确要求 eWallet/other 都必须提供
      // subType（返回 "subType must not be empty for types: [eWallet, other]"）——以实测行为为准
      // The official doc example doesn't list subType, but a live sandbox test confirmed Sumsub
      // requires it for both eWallet/other ("subType must not be empty for types: [eWallet,
      // other]") — trusting the observed live behavior over the doc excerpt
      if (!address) throw new Error('accountIdentifier (address) is required for other');
      if (!subType) throw new Error('subType is required for other');
      break;
    default:
      throw new Error(`unsupported paymentType: ${paymentType}`);
  }
}

/** 按类型拼装 Sumsub POST /resources/applicants/{id}/payments 的 data 对象 */
/** Assembles the data object for Sumsub POST /resources/applicants/{id}/payments, per type */
function buildSumsubPaymentData(paymentType, { address, currencyCode, cryptoChain, fullName, validUntil, subType }) {
  switch (paymentType) {
    case 'bankCard':    return { type: 'bankCard', fullName, accountIdentifier: address, validUntil };
    case 'bankAccount': return { type: 'bankAccount', fullName, accountIdentifier: address };
    case 'eWallet':      return { type: 'eWallet', subType, accountIdentifier: address };
    case 'other':        return { type: 'other', subType, accountIdentifier: address };
    case 'cryptoWallet':
    default:
      return { type: 'cryptoWallet', cryptoChain, currencyCode, accountIdentifier: address };
  }
}

/**
 * 按 Sumsub 官方 KYB "Create an applicant" 接口的 fixedInfo.companyInfo 字段结构拼装。
 * 官方必填字段只有 companyName + country（连同顶层 type: 'company' 和 URL 上的 levelName 一起，
 * 见 https://docs.sumsub.com/reference/autokyb-api-examples#request-example）；registrationNumber
 * 官方示例里出现过，但不在必填列表里，作为可选补充信息。此前版本用的是 fullName/address.country/
 * ceo/residenceCountry 这套字段、且提交在顶层 info 下——既没有 fixedInfo.companyInfo 这层嵌套，
 * 也没有 companyName/registrationNumber 这两个字段，与官方接口实际要求的形状不符，已改正。
 * Assembles per Sumsub's official KYB "Create an applicant" endpoint's fixedInfo.companyInfo field
 * structure. The only officially required fields are companyName + country (alongside the top-level
 * type: 'company' and the URL's levelName, see
 * https://docs.sumsub.com/reference/autokyb-api-examples#request-example); registrationNumber
 * appears in the official example but isn't in the required list, so it's kept as optional extra
 * info. The previous version used fullName/address.country/ceo/residenceCountry submitted under a
 * top-level info key — neither the fixedInfo.companyInfo nesting nor the companyName/
 * registrationNumber field names matched what the actual endpoint requires; this has been corrected.
 */
// 返回的是 fixedInfo.companyInfo 这一层本身（不含外层 fixedInfo/companyInfo 包装）——DB 的
// company_info JSONB 列直接存这个扁平对象，调用 Sumsub 时由 createClient() 在外面套上
// { companyInfo: ... } 再作为 fixedInfo 传入，两处用途各自加自己需要的包装，避免 DB 里存一层
// 无意义的嵌套（company_info.companyInfo.companyName）。
// Returns the fixedInfo.companyInfo layer itself (no outer fixedInfo/companyInfo wrapper) — the DB's
// company_info JSONB column stores this flat object directly; when calling Sumsub, createClient()
// wraps it in { companyInfo: ... } to pass as fixedInfo. Each consumer adds its own wrapper as
// needed, avoiding a pointless extra nesting level in the DB (company_info.companyInfo.companyName).
// incorporatedOn/type/email/phone/website 是"免 KYB 验证导入"（ingestCompanyClient()）专用的
// 可选补充字段——createClient()/importClient() 的调用方不会传这几个 key，所以对它们完全透明，
// 不影响既有行为；统一放在这一个函数里是为了让 DB 落库的 company_info 与提交给 Sumsub 的
// fixedInfo.companyInfo 始终是同一份数据，不搞两套构造逻辑。
// incorporatedOn/type/email/phone/website are optional extra fields specific to the "KYB-exempt
// ingest import" (ingestCompanyClient()) — callers of createClient()/importClient() never pass
// these keys, so this is fully transparent to them and doesn't change existing behavior; keeping
// this in one function ensures the company_info persisted to the DB and the fixedInfo.companyInfo
// submitted to Sumsub always stay the same data, instead of maintaining two separate builders.
function buildCompanyInfo(input) {
  const { companyName, registrationNumber, country, incorporatedOn, type, email, phone, website } = input;
  if (!companyName) throw new Error('companyName is required');
  if (!country)      throw new Error('country is required');

  return {
    companyName,
    ...(registrationNumber ? { registrationNumber } : {}),
    country,
    ...(incorporatedOn ? { incorporatedOn } : {}),
    ...(type ? { type } : {}),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    ...(website ? { website } : {}),
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 校验 + 规整多通知邮箱字段（英文分号 ; 分隔，支持给一个客户配置多个合规提醒收件人）。
 * 空值直接放行（notify_email 本身是选填字段）；非空则逐个校验格式，任意一个不合法就整体拒绝
 * （不做"丢弃非法的、保留合法的"这种静默纠错——录入错误应该让操作者当场知道，而不是发现某个
 * 收件人从未收到过邮件才回头排查）。返回值按 ; 重新拼接、去除多余空白，供落库使用。
 * 实际发信时按 ; 拆分成多个收件人的逻辑在 modules/src/notification/notification.service.js 的
 * formatRecipients()，这里只负责创建/更新时的格式校验，两处各自独立解析，不共享代码
 * （modules/ 下的模块设计上不反向依赖 src/services 的项目专属代码）。
 *
 * Validates + normalizes the multi-notification-email field (semicolon-separated, supports
 * configuring multiple compliance-notification recipients per client). Empty values pass through
 * untouched (notify_email itself is optional); non-empty values are validated one by one — a
 * single invalid address rejects the whole input (no silent "drop the invalid ones, keep the valid
 * ones" — a data-entry mistake should surface immediately to the operator, not get discovered later
 * when some recipient turns out to have never received anything). Returns the value rejoined with
 * ';', with extraneous whitespace stripped, ready to persist. The actual send-time splitting into
 * multiple recipients lives separately in formatRecipients() in
 * modules/src/notification/notification.service.js — the two parse independently and share no code
 * (modules/ is designed to never depend back on src/services' project-specific code).
 */
/**
 * sourceKey 规范化：Sumsub Transaction Monitoring 的 Source Key 名称，选填。空白 / 未提供一律存成
 * null（提交时不带该参数）；非空则去首尾空格，长度上限 255（与库字段一致）。
 * Normalizes sourceKey: the Sumsub Transaction Monitoring Source Key name, optional. Blank / omitted
 * is stored as null (the parameter is then not submitted); non-empty is trimmed, capped at 255
 * characters (matching the column).
 */
function normalizeSourceKey(sourceKey) {
  if (sourceKey === undefined) return undefined;
  const key = sourceKey === null ? '' : String(sourceKey).trim();
  if (!key) return null;
  if (key.length > 255) throw new Error('sourceKey must be 255 characters or fewer');
  return key;
}

function validateNotifyEmail(notifyEmail, field = 'notifyEmail') {
  if (!notifyEmail) return notifyEmail;
  const emails = String(notifyEmail).split(';').map(e => e.trim()).filter(Boolean);
  if (!emails.length) return null;
  const invalid = emails.filter(e => !EMAIL_RE.test(e));
  if (invalid.length) {
    throw new Error(`${field} contains invalid address(es): ${invalid.join(', ')}`);
  }
  return emails.join(';');
}

/**
 * 白名单管理邮箱（whitelistNotifyEmail）：与 notifyEmail 同样的多邮箱（; 分隔）校验规则。它只用于与白名单
 * 相关的邮件（对手方确认链接、入金陌生发送方通知及提醒、白名单沿用邮箱告知）；为空时不回退到 notifyEmail。
 * Whitelist management mailbox (whitelistNotifyEmail): the same multi-address (; separated) validation as
 * notifyEmail. Used only by whitelist-related emails (counterparty confirm links, the inbound unknown-sender
 * notice and its reminder, the auto-filled-email notice); when empty it does NOT fall back to notifyEmail.
 */
function validateWhitelistNotifyEmail(value) {
  return validateNotifyEmail(value, 'whitelistNotifyEmail');
}

/**
 * 创建一个本公司客户：先调 Sumsub 创建/复用 applicant（按 externalUserId 去重，
 * 见 applicant-service.js.getOrCreateApplicant），成功后再落库——避免出现"本地已建、
 * Sumsub 未建"的孤儿记录；Sumsub 端已是幂等操作，DB 写入失败可直接重试整个调用。
 *
 * Creates a company client: first calls Sumsub to create/reuse the applicant (deduped by
 * externalUserId, see applicant-service.js.getOrCreateApplicant), only persisting locally after
 * that succeeds — avoiding an orphan "created locally but not in Sumsub" record. The Sumsub side is
 * already idempotent, so a DB write failure can simply be retried by calling this again.
 */
async function createClient(input) {
  const { externalUserId, fireblocksWorkspaceId, notifyEmail, env, levelName } = input;
  if (!externalUserId)        throw new Error('externalUserId is required');
  if (!fireblocksWorkspaceId) throw new Error('fireblocksWorkspaceId is required');
  // levelName 现在是必填项：它既是创建 Applicant 时 URL 上的 KYB level，也是后续生成 WebSDK
  // 链接（POST /resources/sdkIntegrations/levels/-/websdkLink）时必须严格一致的同一个值
  // （官方文档明确警告两步的 levelName 不一致会失败）。在客户登记时就固定下来存进这条记录，
  // 后续生成链接直接复用，不必每次人工重复填写、也不会存在两处输入不一致的风险。
  // levelName is now required: it's both the KYB level used in the Applicant-creation URL and the
  // exact same value that must later be used when generating a WebSDK link (POST
  // /resources/sdkIntegrations/levels/-/websdkLink) — the official docs explicitly warn that a
  // mismatch between the two steps fails. Locking it in at registration time and reusing it from
  // this record for link generation avoids re-typing it (and the risk of the two entries drifting
  // apart).
  if (!levelName)              throw new Error('levelName is required');

  const companyInfo = buildCompanyInfo(input);
  const validatedNotifyEmail = validateNotifyEmail(notifyEmail);
  const validatedWhitelistNotifyEmail = validateWhitelistNotifyEmail(input.whitelistNotifyEmail);
  const normalizedSourceKey = normalizeSourceKey(input.sourceKey);

  const { applicant } = await applicantService.getOrCreateApplicant(externalUserId, {
    type: 'company', fixedInfo: { companyInfo }, levelName, env,
  });

  const clientRow = await companyClientPersist.createClient({
    externalUserId, fireblocksWorkspaceId, companyInfo, levelName, notifyEmail: validatedNotifyEmail, whitelistNotifyEmail: validatedWhitelistNotifyEmail, sourceKey: normalizedSourceKey, env,
  });
  const updated = await companyClientPersist.markApplicantCreated(clientRow.id, applicant.id);
  return updated || clientRow;
}

/**
 * "免 KYB 验证"添加：该企业身份的 KYB 验证已经在其它渠道完成（非本次由 Sumsub 走审核流程），
 * 直接把公司信息连同"已通过"的验证结果一次性提交给 Sumsub 的 Import Applicant 接口
 * （applicantService.ingestCompletedApplicant() → POST /resources/applicants/-/ingestCompleted
 * ?levelName=），创建一个落地即为 reviewStatus=completed/reviewAnswer=GREEN 的 applicant——
 * Sumsub 不会重新发起任何验证流程，客户无需进行任何操作。
 *
 * 除"调 Sumsub 的接口不同"外，其余全部复用 createClient() 的逻辑：companyName/country 必填校验、
 * notifyEmail 格式校验、落库方式（companyClientPersist.createClient() + markApplicantCreated()）。
 * levelName 与 createClient() 一样是必填项且不做任何默认值兜底——这里额外要求：官方文档明确
 * levelName 必须是专门为企业(KYB)申请人配置的验证级别，不能使用个人 KYC 的级别，本函数信任
 * 调用方（前端表单）传入的值，不做二次校验（无法在服务端可靠区分一个 levelName 字符串到底是
 * 不是"KYB 专用"，这属于 Sumsub 后台配置层面的信息）。
 *
 * 落库成功后立即 best-effort 调用既有 refreshKybStatus()——按理这里几乎不会失败（毕竟
 * reviewAnswer 是我们自己刚设的 GREEN），但复用同一个函数重新查一次 Sumsub 而不是本地直接
 * 假设 kyb_status='approved'，保持"以 Sumsub 实际返回结果为准"这一个口径，与 importClient()
 * 一致；万一 Sumsub 侧因为某种原因没有如实落地 completed/GREEN，也能在这一步被发现而不是被
 * 掩盖。
 *
 * "KYB-exempt" add: this company identity's KYB verification has already been completed elsewhere
 * (not via Sumsub's own review flow this time) — submits the company info together with an
 * "already passed" review result in one call to Sumsub's Import Applicant endpoint
 * (applicantService.ingestCompletedApplicant() → POST
 * /resources/applicants/-/ingestCompleted?levelName=), creating an applicant that lands as
 * reviewStatus=completed/reviewAnswer=GREEN immediately — Sumsub does not re-trigger any
 * verification flow and the client doesn't need to do anything.
 *
 * Reuses all of createClient()'s logic except "which Sumsub endpoint gets called": companyName/
 * country required validation, notifyEmail format validation, the same persistence path
 * (companyClientPersist.createClient() + markApplicantCreated()). levelName is required just like
 * createClient(), with no default fallback — additionally, per the official docs it must be a
 * level configured specifically for company (KYB) applicants, not an individual KYC level; this
 * function trusts the caller (the frontend form) to supply the right value and does not
 * second-guess it (the server can't reliably tell from a levelName string alone whether it's
 * "KYB-specific" — that's Sumsub dashboard configuration info).
 *
 * On successful persistence, immediately best-effort calls the existing refreshKybStatus() —
 * this should almost never fail (the reviewAnswer is GREEN because we just set it ourselves), but
 * reusing the same function to re-query Sumsub — rather than locally assuming
 * kyb_status='approved' — keeps the same "trust what Sumsub actually reports" standard used by
 * importClient(); if Sumsub somehow didn't actually land completed/GREEN for some reason, this
 * step surfaces that instead of papering over it.
 */
async function ingestCompanyClient(input) {
  const { externalUserId, fireblocksWorkspaceId, notifyEmail, env, levelName } = input;
  if (!externalUserId)        throw new Error('externalUserId is required');
  if (!fireblocksWorkspaceId) throw new Error('fireblocksWorkspaceId is required');
  if (!levelName)              throw new Error('levelName is required');

  const companyInfo = buildCompanyInfo(input);
  const validatedNotifyEmail = validateNotifyEmail(notifyEmail);
  const validatedWhitelistNotifyEmail = validateWhitelistNotifyEmail(input.whitelistNotifyEmail);
  const normalizedSourceKey = normalizeSourceKey(input.sourceKey);

  const applicant = await applicantService.ingestCompletedApplicant(externalUserId, {
    fixedInfo: { companyInfo }, levelName, env,
  });

  const clientRow = await companyClientPersist.createClient({
    externalUserId, fireblocksWorkspaceId, companyInfo, levelName, notifyEmail: validatedNotifyEmail, whitelistNotifyEmail: validatedWhitelistNotifyEmail, sourceKey: normalizedSourceKey, env,
  });
  const updated = await companyClientPersist.markApplicantCreated(clientRow.id, applicant.id);
  const finalClient = updated || clientRow;

  try {
    return await refreshKybStatus(finalClient.id, env);
  } catch (e) {
    console.warn(`[Company Client] 免KYB导入后回填 KYB 状态失败 (clientId=${finalClient.id}):`, e?.response?.data || e.message);
    return finalClient;
  }
}

/**
 * 从 Sumsub applicant 详情里提取 fixedInfo.companyInfo 形状的公司信息——"导入已有客户"功能专用，
 * 与 createClient() 走的 buildCompanyInfo()（校验前端手填的扁平输入）互补：这里是从 Sumsub
 * 已经落库的数据里反向抽取，同一个 applicant 可能把 companyInfo 存在 info.companyInfo（已确认/
 * 可编辑信息）或 fixedInfo.companyInfo（创建时提交的不可变信息）两处之一，优先取 info（更接近
 * "当前生效值"），取不到再退回 fixedInfo。
 *
 * Extracts fixedInfo.companyInfo-shaped company info from a Sumsub applicant detail — dedicated to
 * the "import existing client" feature, complementing createClient()'s buildCompanyInfo() (which
 * validates flat manually-typed frontend input): this one reverse-extracts from data Sumsub already
 * has on file. The same applicant may have companyInfo stored under either info.companyInfo
 * (confirmed/editable info) or fixedInfo.companyInfo (immutable info submitted at creation time) —
 * info is preferred (closer to "the currently effective value"), falling back to fixedInfo when absent.
 */
function extractCompanyInfoFromApplicant(applicant) {
  const info = applicant?.info?.companyInfo || applicant?.fixedInfo?.companyInfo || {};
  return {
    companyName: info.companyName || null,
    registrationNumber: info.registrationNumber || null,
    country: info.country || null,
  };
}

/**
 * "导入已有客户"第一步：按 applicantId 查询 Sumsub applicant 详情，供前端预览确认（不写入任何数据）。
 * 附带 alreadyImported 字段——命中说明这个 applicantId 已经导入/创建过，前端应提示不能重复导入
 * 而不是等提交 import 时才收到一个数据库唯一约束报错。
 *
 * Step 1 of "import existing client": looks up a Sumsub applicant's detail by applicantId, for the
 * frontend to preview and confirm (writes nothing). Includes an alreadyImported field — a hit means
 * this applicantId has already been imported/created, so the frontend should warn against a
 * duplicate import rather than only finding out via a database unique-constraint error at submit time.
 */
async function lookupApplicant(applicantId, env) {
  if (!applicantId) throw new Error('applicantId is required');
  const applicant = await applicantService.getApplicant(applicantId, env);
  const existing = await companyClientPersist.findClientByApplicantId(applicant.id);
  return {
    applicantId: applicant.id,
    externalUserId: applicant.externalUserId || null,
    type: applicant.type || null,
    email: applicant.email || null,
    levelName: applicant.review?.levelName || null,
    reviewStatus: applicant.review?.reviewStatus || null,
    reviewAnswer: applicant.review?.reviewResult?.reviewAnswer || null,
    companyInfo: extractCompanyInfoFromApplicant(applicant),
    alreadyImported: existing ? { clientId: existing.id, status: existing.status } : null,
  };
}

/**
 * "导入已有客户"第二步：把一个已经存在的 Sumsub applicant 登记为本公司客户，跳过
 * createClient() 里"调用 Sumsub 创建 applicant"这一步——适用于该企业身份此前已经通过其它
 * 渠道/历史数据在 Sumsub 建过 applicant，本次只需要在本系统里补登记 Workspace 归属 + 通知邮箱，
 * 使其纳入出金自动化（company-outbound-service.js 按 workspace+vault 匹配 travel_rule_company_clients）。
 *
 * 复用 createClient() 里除"调 Sumsub 创建"之外的全部逻辑：companyName/country 必填校验
 * （buildCompanyInfo()）、notifyEmail 格式校验（validateNotifyEmail()）、levelName 必填（导入
 * 场景下取自 Sumsub 侧已有的 review.levelName，同样不可为空——原因见 createClient() 的注释：
 * 后续生成 WebSDK 链接必须复用同一个 levelName）。导入前用
 * companyClientPersist.findClientByApplicantId() 主动查重，给出比原始数据库唯一约束报错更友好
 * 的提示。
 *
 * 导入成功后 best-effort 顺带调用既有 refreshKybStatus()——该 applicant 大概率早就审核完成，
 * 直接回填一次当前 KYB 状态，省得运营导入后还要再手动点一次"刷新 KYB"；回填失败不影响导入
 * 本身已经成功这个结果（新客户记录仍然是 kyb_status='pending' 的默认值，后续可以再手动刷新）。
 *
 * Step 2 of "import existing client": registers an already-existing Sumsub applicant as a company
 * client, skipping the "call Sumsub to create the applicant" step in createClient() — for when this
 * company identity already has an applicant created via another channel/historical data, and this
 * import only needs to register the Workspace association + notification email locally so it's
 * picked up by outbound automation (company-outbound-service.js matches
 * travel_rule_company_clients by workspace+vault).
 *
 * Reuses all of createClient()'s logic except "call Sumsub to create": companyName/country required
 * (buildCompanyInfo()), notifyEmail format validation (validateNotifyEmail()), levelName required
 * (in the import case, taken from Sumsub's existing review.levelName, likewise never empty — see
 * createClient()'s comment: later WebSDK link generation must reuse the exact same levelName).
 * Before importing, proactively dedupes via companyClientPersist.findClientByApplicantId(), giving a
 * friendlier message than a raw database unique-constraint error.
 *
 * On successful import, best-effort also calls the existing refreshKybStatus() — this applicant has
 * likely already completed review, so its current KYB status is backfilled right away, sparing staff
 * a separate manual "Refresh KYB" click after importing; a backfill failure doesn't affect the fact
 * that the import itself already succeeded (the new client record simply keeps the default
 * kyb_status='pending' and can be refreshed manually later).
 */
async function importClient(input) {
  const { applicantId, fireblocksWorkspaceId, notifyEmail, env } = input;
  if (!applicantId)           throw new Error('applicantId is required');
  if (!fireblocksWorkspaceId) throw new Error('fireblocksWorkspaceId is required');

  const existing = await companyClientPersist.findClientByApplicantId(applicantId);
  if (existing) {
    throw new Error(`applicantId ${applicantId} 已经导入过（本地客户 id=${existing.id}），不能重复导入`);
  }

  const applicant = await applicantService.getApplicant(applicantId, env);
  const companyInfo = buildCompanyInfo(extractCompanyInfoFromApplicant(applicant));
  const levelName = applicant.review?.levelName;
  if (!levelName) throw new Error('无法从该 Sumsub applicant 获取 levelName（review.levelName 为空），无法导入');
  const externalUserId = applicant.externalUserId;
  if (!externalUserId) throw new Error('该 Sumsub applicant 没有 externalUserId，无法导入');

  const validatedNotifyEmail = validateNotifyEmail(notifyEmail);
  const validatedWhitelistNotifyEmail = validateWhitelistNotifyEmail(input.whitelistNotifyEmail);
  const normalizedSourceKey = normalizeSourceKey(input.sourceKey);

  const clientRow = await companyClientPersist.createClient({
    externalUserId, fireblocksWorkspaceId, companyInfo, levelName, notifyEmail: validatedNotifyEmail, whitelistNotifyEmail: validatedWhitelistNotifyEmail, sourceKey: normalizedSourceKey, env,
  });
  const updated = await companyClientPersist.markApplicantCreated(clientRow.id, applicant.id);
  const finalClient = updated || clientRow;

  try {
    return await refreshKybStatus(finalClient.id, env);
  } catch (e) {
    console.warn(`[Company Client] 导入后回填 KYB 状态失败 (clientId=${finalClient.id}):`, e?.response?.data || e.message);
    return finalClient;
  }
}

async function listClients(filters) {
  return companyClientPersist.listClients(filters);
}

async function getClient(clientId) {
  return companyClientPersist.getClient(clientId);
}

async function updateClient(clientId, patch) {
  const validatedPatch = { ...patch };
  if (patch?.notifyEmail !== undefined) validatedPatch.notifyEmail = validateNotifyEmail(patch.notifyEmail);
  if (patch?.whitelistNotifyEmail !== undefined) validatedPatch.whitelistNotifyEmail = validateWhitelistNotifyEmail(patch.whitelistNotifyEmail);
  if (patch?.sourceKey !== undefined)   validatedPatch.sourceKey   = normalizeSourceKey(patch.sourceKey);
  return companyClientPersist.updateClient(clientId, validatedPatch);
}

/**
 * 硬删除，级联清理关联表——具体语义见 company-client-persistence-service.js 的 deleteClient()
 * 头部注释（用户已确认接受，2026-08-07）。本方法不做额外业务逻辑，纯转发。
 * Hard delete, cascading cleanup of related tables — see the header comment on deleteClient() in
 * company-client-persistence-service.js for the exact semantics (confirmed accepted by the user,
 * 2026-08-07). No extra business logic here, a pure passthrough.
 */
async function deleteClient(clientId) {
  return companyClientPersist.deleteClient(clientId);
}

/**
 * 提交进 Wallet Address Book 前先查一遍这个地址+资产+链是否已经登记过，登记过就跳过、不重复提交。
 * 用户明确要求加这一步判重。官方文档给的 "Get Wallet Address Record" 响应示例只有
 * walletAddressHash/walletAddress/createdAt/source 四个字段，一度以为这个接口按地址查不到
 * asset/chain、无法做"地址+资产+链"的复合判重——实测（沙箱环境）发现命中时的真实响应其实还带了
 * asset/chain/vaspIdOwner/dataOwnerClientId，文档示例只是简化展示，实际可以按这三个维度一起比对。
 * 未命中时实测返回的不是 4xx 错误，而是 200 状态码 + 空字符串 body（不是 JSON 对象），
 * `existing?.walletAddress` 对空字符串取属性天然是 undefined，判断逻辑不需要特殊分支即可正确落到
 * "视为未登记"。查询本身抛异常（网络错误等真正的异常情况）时同样按"未登记"处理、继续尝试导入——
 * 导入接口本身是幂等的 upsert 语义（官方文档：同地址重复提交不会报错），查询环节的失败不应该阻止
 * 最终写入。
 *
 * Checks whether an (address, asset, chain) combination is already registered in the Wallet Address
 * Book before submitting it, skipping the import when it already is. Added per the user's explicit
 * request. The official docs' example response for "Get Wallet Address Record" only shows
 * walletAddressHash/walletAddress/createdAt/source, which initially looked like this endpoint
 * couldn't return asset/chain for an (address, asset, chain) composite dedup check — testing against
 * the real sandbox showed a hit actually also carries asset/chain/vaspIdOwner/dataOwnerClientId; the
 * docs' example was just simplified, and all three dimensions can genuinely be compared. A miss
 * returns not a 4xx error but HTTP 200 with an empty string body (not a JSON object) in practice —
 * accessing `.walletAddress` on that empty string is naturally undefined, so the check below falls
 * through to "not registered" without needing a special branch. An actual thrown exception from the
 * lookup itself (a real network error, etc.) is likewise treated as "not registered" and the import
 * proceeds anyway — the import endpoint itself is an idempotent upsert (the docs note resubmitting
 * the same address doesn't error), so a lookup failure shouldn't block the actual write.
 */
async function ensureWalletAddressBookEntry({ address, asset: rawAsset, chain: rawChain }, env) {
  // Sumsub 的 Wallet Address Book 里存通用币种代码 + 链，所以判重比较和导入都用转换后的值
  // Sumsub's Wallet Address Book stores the generic currency code + chain, so both the dedup comparison and the import use the converted values
  const { currencyCode: asset, cryptoChain: chain } = resolveAsset(rawAsset, rawChain);
  try {
    const existing = await trService.getWalletAddressRecord(address, env);
    if (existing?.walletAddress && existing.asset === asset && existing.chain === (chain || asset)) {
      console.log(`[Company Client] Wallet Address Book 已存在相同 地址+资产+链 记录，跳过重复提交 (address=${address}, asset=${asset}, chain=${chain || asset}, source=${existing.source || '-'})`);
      return;
    }
  } catch (e) {
    console.log(`[Company Client] Wallet Address Book 查询未命中/失败，继续尝试导入 (address=${address}):`, e?.response?.data?.description || e.message);
  }
  await trService.importWalletAddresses([{ walletAddress: address, asset, chain: chain || asset }], env);
  console.log(`[Company Client] Wallet Address Book 已提交 (address=${address}, asset=${asset}, chain=${chain || asset})`);
}

/**
 * 步骤3：手动"添加 payment"——绑定支付方式到客户（支持全部 5 种 Sumsub 类型），
 * 若提供了 accountIdentifier（address）同时关联到 Sumsub applicant。
 *
 * 2026-08-26 按用户提供的官方文档要求新增第三步：cryptoWallet 类型时，除了原有的"关联到
 * applicant 的 Payment Method"（供入站 Travel Rule 数据按 payment method 自动匹配 applicant），
 * 再额外调用 Sumsub 的 Wallet Address Book 导入接口（POST /resources/kyt/walletAddress/import）——
 * 这是官方文档里"完整自动化 VASP 归属"两步中的第一步，让其它 VASP 发起交易时 Sumsub 能识别这个
 * 地址属于本 VASP。资产/链两个参数直接复用已经查到的 vault 信息（currencyCode/cryptoChain），
 * 不做额外映射/换算。这一步是 VASP 账户级别的操作，不依赖 client.sumsub_applicant_id 是否已存在，
 * 与下面的 Payment Method 关联相互独立，一个失败不影响另一个（best-effort，仅 warn）。
 * 三个调用方（本函数、bindVaultAddressesFromCache()、handleVaultAssetAddedWebhook()）都共用这个
 * 函数，因此手动添加/批量绑定/webhook 自动绑定三条路径都会一并覆盖。
 *
 * Step 3: manually "add payment" — binds a payment method to the client (all 5 Sumsub types
 * supported); if an accountIdentifier (address) is provided, also links it to the Sumsub applicant.
 *
 * Added 2026-08-26 per the official docs the user supplied, a third step for cryptoWallet: besides
 * the existing "link to the applicant's Payment Method" (which lets inbound Travel Rule data
 * auto-match the applicant by payment method), also calls Sumsub's Wallet Address Book import
 * endpoint (POST /resources/kyt/walletAddress/import) — the first of the two steps the official docs
 * describe for "fully automated VASP attribution," letting other VASPs' Sumsub recognize this address
 * as belonging to this VASP when they initiate a transaction. The asset/chain params reuse the vault
 * info already on hand (currencyCode/cryptoChain) as-is, with no extra mapping/conversion. This step
 * is VASP-account-scoped and doesn't depend on client.sumsub_applicant_id existing; it's independent
 * of the Payment Method linking below — one failing doesn't affect the other (best-effort, warn
 * only). All three call sites (this function, bindVaultAddressesFromCache(),
 * handleVaultAssetAddedWebhook()) share this function, so manual add / bulk bind-from-cache / webhook
 * auto-bind all pick this up together.
 */
async function addVaultBinding(clientId, params) {
  const {
    vaultAccountId, address, assetId, currencyCode, cryptoChain,
    fullName, validUntil, subType, externalId, env,
  } = params;
  const paymentType = params.paymentType || 'cryptoWallet';

  const client = await companyClientPersist.getClient(clientId);
  if (!client) throw new Error(`company client not found: ${clientId}`);
  validatePaymentFields(paymentType, { vaultAccountId, address, currencyCode, cryptoChain, fullName, validUntil, subType });

  const binding = await companyClientPersist.addVaultBinding(clientId, {
    vaultAccountId, address, assetId: assetId || cryptoChain, paymentType, currencyCode, cryptoChain, fullName, validUntil, subType,
  });

  if (paymentType === 'cryptoWallet' && address && currencyCode) {
    try {
      await ensureWalletAddressBookEntry({ address, asset: currencyCode, chain: cryptoChain || currencyCode }, env || client.env);
    } catch (e) {
      console.warn(`[Company Client] Wallet Address Book 提交失败 (clientId=${clientId}, address=${address}):`, e?.response?.data || e.message);
    }
  }

  let sumsubPayment = null;
  if (address && client.sumsub_applicant_id) {
    try {
      sumsubPayment = await walletService.linkWalletToApplicant(
        client.sumsub_applicant_id,
        {
          externalId: externalId || `${paymentType}_${vaultAccountId || address}_${Date.now()}`,
          data: buildSumsubPaymentData(paymentType, { address, currencyCode, cryptoChain, fullName, validUntil, subType }),
        },
        env || client.env
      );
    } catch (e) {
      console.warn(`[Company Client] Sumsub payments 关联失败 (clientId=${clientId}):`, e?.response?.data || e.message);
    }
  }
  return { binding, sumsubPayment };
}

async function listVaultBindings(clientId) {
  return companyClientPersist.listVaultBindings(clientId);
}

/**
 * 从 Vault 地址缓存（fireblocks_vault_addresses）批量选择地址绑定给客户，作为 addVaultBinding()
 * 手动逐条填写方式之外的第二种绑定路径："选择客户 → 自动定位其 Workspace → 从该 Workspace 已
 * 同步的地址缓存里勾选一批 → 一次性提交"。
 *
 * 每个选中的缓存行按 cryptoWallet 类型逐条复用 addVaultBinding() 的完整既有逻辑（本地登记表
 * upsert + 有 accountIdentifier 时调用 Sumsub POST /resources/applicants/{id}/payments 关联到该
 * 客户的 applicantId）——不重新实现一遍绑定/Sumsub 调用，只是换了一种"参数从哪来"的方式。
 * currencyCode/cryptoChain 缓存表里没有分别存（Fireblocks 的 asset_id 本身就是形如 "USDT_ERC20"
 * 的复合资产标识，无法可靠拆成两个独立字段），统一用 asset_id 同时填充这两个参数——与项目里
 * 其它"原生代币场景下 cryptoChain 与 currencyCode 相同"的既有兜底约定一致。
 *
 * 每一条无论成功失败都继续处理下一条（不因单条失败中断整批），失败原因记在对应结果项里，
 * 由调用方（前端）按行展示。成功的每一条都会调用 vaultAddressService.setOwner() 把这份缓存地址
 * 标记为归属该客户的 externalUserId，供后续在缓存列表/选择器里识别"这条地址已经绑定给谁"。
 *
 * Bulk-selects addresses from the Vault address cache (fireblocks_vault_addresses) to bind to a
 * client — a second binding path alongside addVaultBinding()'s manual one-at-a-time form: "pick a
 * client -> auto-locate its Workspace -> check off a batch of addresses already synced for that
 * Workspace -> submit them all at once."
 *
 * Each selected cache row reuses addVaultBinding()'s complete existing logic as a cryptoWallet-type
 * binding (local registry upsert + calling Sumsub POST /resources/applicants/{id}/payments to link
 * it to that client's applicantId when an accountIdentifier is present) — the binding/Sumsub-call
 * logic itself isn't reimplemented, only where the parameters come from changes. The cache table
 * doesn't store currencyCode/cryptoChain separately (Fireblocks' asset_id is itself a compound
 * asset identifier like "USDT_ERC20" that can't be reliably split into two independent fields), so
 * asset_id is used to fill both parameters — consistent with this project's existing fallback
 * convention elsewhere ("cryptoChain equals currencyCode for native-token scenarios").
 *
 * Every entry is processed regardless of whether earlier ones failed (one failure doesn't abort the
 * batch); the failure reason is recorded on that result item, for the caller (frontend) to display
 * per row. Every successful entry also calls vaultAddressService.setOwner() to mark that cached
 * address as owned by the client's externalUserId, so later cache listings/pickers can show which
 * client an address is already bound to.
 *
 * @param {number} clientId
 * @param {number[]} vaultAddressIds - fireblocks_vault_addresses.id 列表 / list of fireblocks_vault_addresses.id
 * @param {string} [env]
 * @returns {Promise<Array<{vaultAddressId, success, address?, binding?, sumsubPayment?, error?}>>}
 */
async function bindVaultAddressesFromCache(clientId, vaultAddressIds, env) {
  if (!Array.isArray(vaultAddressIds) || !vaultAddressIds.length) {
    throw new Error('vaultAddressIds is required');
  }
  const client = await companyClientPersist.getClient(clientId);
  if (!client) throw new Error(`company client not found: ${clientId}`);

  const results = [];
  for (const vaultAddressId of vaultAddressIds) {
    try {
      const cached = await vaultAddressService.getById(vaultAddressId);
      if (!cached) { results.push({ vaultAddressId, success: false, error: 'cached address not found' }); continue; }

      const { binding, sumsubPayment } = await addVaultBinding(clientId, {
        paymentType: 'cryptoWallet',
        vaultAccountId: cached.vault_account_id,
        address: cached.address,
        currencyCode: cached.asset_id,
        cryptoChain: cached.asset_id,
        env: env || client.env,
      });
      await vaultAddressService.setOwner(vaultAddressId, client.external_user_id);
      results.push({ vaultAddressId, success: true, address: cached.address, binding, sumsubPayment });
    } catch (e) {
      results.push({ vaultAddressId, success: false, error: e?.response?.data || e.message });
    }
  }
  return results;
}

/**
 * 删除一条 Vault/Payment 绑定：目前只删本地登记表。
 * Sumsub 官方 API 文档只公开了 Add Payment Method（POST /resources/applicants/{id}/payments），
 * 没有查到对应的删除/移除端点（也没有把创建时返回的 Sumsub payment id 落库），所以这里不会、也
 * 暂时无法联动删除 Sumsub 侧的记录——如果误绑定时已经调用成功了 Sumsub payments 关联，需要人工
 * 到 Sumsub 后台核实/清理。
 * Deletes a Vault/Payment binding: currently local-registry-only.
 * Sumsub's public API docs only document Add Payment Method
 * (POST /resources/applicants/{id}/payments); no corresponding delete/remove endpoint was found
 * (and the Sumsub payment id returned at creation time isn't persisted either), so this cannot also
 * remove the Sumsub-side record for now — if a mis-bound entry was already successfully linked to
 * Sumsub, it needs to be manually reviewed/cleaned up in the Sumsub dashboard.
 */
async function deleteVaultBinding(clientId, vaultBindingId) {
  return companyClientPersist.deleteVaultBinding(clientId, vaultBindingId);
}

/**
 * Fireblocks Webhook: `vault_account.asset.added` —— Vault 账户新挂载了一个资产
 * （data.accountId/accountName/assetId），按用户需求的流程自动处理：
 *   1. 解析地址 + 链信息（GET /v1/assets/{assetId} 拿 blockchainId 等），upsert 进 Vault 地址缓存
 *      （fireblocks-vault-address-service.js 的 upsertFromAssetAddedEvent()）
 *   2. 检查该 vault/资产是否已经有 Vault/Payment 绑定记录（companyClientPersist.findClientByVaultOrAddress）
 *   3. 已绑定：到此为止，不重复处理
 *   4. 未绑定：检查这个 workspace 是否只绑定了唯一一个本公司客户
 *      （companyClientPersist.listClientsByWorkspace）——只有唯一一个才能确定这笔新资产该归属谁；
 *      绑定了不止一个（或一个都没有）时无法自动判断归属，跳过，留给运营人工在"🔗 Vault/Payment 绑定"
 *      面板手动处理
 *   5. 唯一命中：复用既有 addVaultBinding()（cryptoWallet 类型）完整逻辑——本地登记表 upsert +
 *      调用 Sumsub POST /resources/applicants/{id}/payments 关联到该客户的 applicantId，
 *      与手动"添加 payment"、"从缓存批量绑定"两条既有路径共享同一段绑定+关联逻辑
 *
 * 每一步都不允许因为下一步失败而回滚上一步——地址缓存写入成功即成功，不因为后续自动绑定判断
 * 失败/跳过而撤销；由调用方（fireblocks-routes.js）负责捕获异常，不让单次 webhook 处理异常打断
 * 后续 webhook。
 *
 * Fireblocks webhook: `vault_account.asset.added` — a Vault account just had a new asset attached
 * (data.accountId/accountName/assetId). Handled per the requested flow:
 *   1. Resolve the address + chain info (GET /v1/assets/{assetId} for blockchainId etc.), upsert
 *      into the Vault address cache (upsertFromAssetAddedEvent() in fireblocks-vault-address-service.js)
 *   2. Check whether this vault/asset already has a Vault/Payment binding
 *      (companyClientPersist.findClientByVaultOrAddress)
 *   3. Already bound: stop here, don't reprocess
 *   4. Not bound: check whether this workspace is bound to exactly one company client
 *      (companyClientPersist.listClientsByWorkspace) — only exactly one lets us determine who this
 *      new asset belongs to; bound to more than one (or none) means ownership can't be
 *      auto-determined, so it's skipped and left for an operator to handle manually in the
 *      "Vault/Payment Binding" panel
 *   5. Exactly one match: reuses the existing addVaultBinding() (cryptoWallet type) end to end —
 *      local registry upsert + calling Sumsub POST /resources/applicants/{id}/payments to link it
 *      to that client's applicantId — sharing the same bind+link logic as the existing manual
 *      "add payment" and "bulk bind from cache" paths
 *
 * No step rolls back an earlier one on failure — the address cache write stands on its own even if
 * the auto-bind decision below it fails/is skipped; the caller (fireblocks-routes.js) is
 * responsible for catching exceptions so a single webhook's failure doesn't interrupt subsequent ones.
 */
async function handleVaultAssetAddedWebhook(data, workspaceId, env) {
  const vaultAccountId   = data?.accountId;
  const vaultAccountName = data?.accountName;
  const assetId           = data?.assetId;
  if (!vaultAccountId || !assetId) {
    return { action: 'skipped', reason: 'missing_accountId_or_assetId' };
  }

  const cached = await vaultAddressService.upsertFromAssetAddedEvent({
    workspaceId, vaultAccountId, vaultAccountName, assetId,
  });
  if (!cached) {
    return { action: 'skipped', reason: 'address_not_resolved', vaultAccountId, assetId };
  }

  // 账户+地址+资产三个维度都匹配才算"这个资产已经绑过"，避免同一 vault 账户下其它资产的既有
  // 绑定把这次新增的资产误判成重复处理（见 findExistingVaultAssetBinding() 头部注释，含
  // 2026-08-26 为什么不比较 crypto_chain 的修正说明）。currencyCode 要和下面真正写入
  // addVaultBinding() 的值完全一致。
  // Requires account + address + asset to all match before treating this asset as "already bound,"
  // avoiding a false match from some other asset's existing binding on the same vault account (see
  // findExistingVaultAssetBinding()'s header comment, including the 2026-08-26 note on why
  // crypto_chain is deliberately excluded). currencyCode here must exactly match what's actually
  // written via addVaultBinding() below.
  const currencyCode = assetId;
  const cryptoChain  = cached.network || assetId;
  const existing = await companyClientPersist.findExistingVaultAssetBinding(workspaceId, String(vaultAccountId), cached.address, currencyCode);
  if (existing) {
    return { action: 'already_bound', clientId: existing.id, cached };
  }

  const candidates = await companyClientPersist.listClientsByWorkspace(workspaceId);
  if (candidates.length !== 1) {
    const reason = candidates.length === 0 ? 'no_client_for_workspace' : 'multiple_clients_for_workspace';
    // 最佳努力发一封运维告警邮件——不能自动绑定意味着这个 vault/地址后续出金会退化走匿名
    // 通用分支1/2，需要运营尽快去"本公司客户管理"手动绑定；邮件发送失败/未配置收件邮箱都只
    // console.warn，不影响本次 webhook 处理本身已经完成的判断结果（跳过绑定这件事已经发生，
    // 不能因为告警邮件失败就让整个 webhook 事件被标记为 error）。
    // Best-effort ops alert email — being unable to auto-bind means outbound transactions from
    // this vault/address will fall through to the generic anonymous Branch 1/2 flow; ops needs to
    // manually bind it via "Company Client Management" ASAP. A send failure/missing recipient only
    // logs a warning and doesn't affect the outcome already decided by this webhook call (the skip
    // already happened — a failed alert email shouldn't make the whole webhook event get marked
    // as an error).
    if (config.mail.defaultNotifyEmail) {
      try {
        await notify.sendVaultUnboundAlertEmail({
          toEmail: config.mail.defaultNotifyEmail,
          workspaceId, vaultAccountId: String(vaultAccountId), address: cached.address,
          assetId, network: cached.network, reason, candidateClientIds: candidates.map(c => c.id),
        });
      } catch (e) {
        console.warn(`[Company Client] Vault 未绑定告警邮件发送失败 (workspaceId=${workspaceId}, vaultAccountId=${vaultAccountId}):`, e.message);
      }
    } else {
      console.warn(`[Company Client] 未配置 DEFAULT_NOTIFY_EMAIL，跳过 Vault 未绑定告警邮件 (workspaceId=${workspaceId}, vaultAccountId=${vaultAccountId})`);
    }
    return {
      action: 'skipped',
      reason,
      candidateClientIds: candidates.map(c => c.id),
      cached,
    };
  }

  const client = candidates[0];
  const { binding, sumsubPayment } = await addVaultBinding(client.id, {
    paymentType   : 'cryptoWallet',
    vaultAccountId: String(vaultAccountId),
    address        : cached.address,
    currencyCode,
    cryptoChain,
    env            : env || client.env,
  });
  // 回写缓存表的归属标记——手动"从缓存选择绑定"路径（bindVaultAddressesFromCache()）一直都会调用
  // setOwner()，这条自动绑定路径之前漏掉了，导致"从 Vault 地址缓存选择绑定"面板的「绑定状态」列
  // 对 webhook 自动绑定的地址永远显示"未绑定"（2026-08-26 用户反查一条 SOL_TEST 地址时发现）。
  // best-effort：cached.id 缺失（数据库不可用等极端情况）时静默跳过，不影响上面已经成功的绑定本身。
  // Writes back the cache table's ownership flag — the manual "bind from cache" path
  // (bindVaultAddressesFromCache()) has always called setOwner(), this auto-bind path was missing it,
  // causing the "bind from Vault address cache" panel's "bound status" column to always show
  // webhook-auto-bound addresses as unbound (found 2026-08-26 while the user was looking into a
  // SOL_TEST address). Best-effort: silently skips if cached.id is missing (e.g. the database was
  // unavailable), without affecting the binding that already succeeded above.
  if (cached.id) {
    await vaultAddressService.setOwner(cached.id, client.external_user_id);
  }
  return { action: 'auto_bound', clientId: client.id, binding, sumsubPayment, cached };
}

/** Sumsub Webhook: applicantReviewed —— 命中本场景登记的客户才更新 kyb_status，未命中忽略 */
/** Sumsub webhook: applicantReviewed — only updates kyb_status when it matches a client registered in this scenario, ignored otherwise */
async function handleApplicantReviewedWebhook(payload) {
  const applicantId = payload.applicantId;
  if (!applicantId) return;
  const reviewAnswer = payload.reviewResult?.reviewAnswer;
  const kybStatus = reviewAnswer === 'GREEN' ? 'approved' : 'rejected';
  const updated = await companyClientPersist.updateKybStatus(applicantId, kybStatus);
  if (updated) {
    console.log(`[Company Client] KYB 状态已更新 (applicantId=${applicantId}, kybStatus=${kybStatus})`);
  }
}

/**
 * 手动刷新 KYB 状态：直接查 Sumsub 当前 applicant 详情，而不是等 applicantReviewed webhook。
 * 用于 webhook 因故没收到/处理失败时手动补齐本地状态（管理面板"刷新 KYB"按钮）。
 * reviewStatus 还不是 completed（审核尚未出最终结果）时原样返回，不改动本地状态。
 *
 * Manually refreshes KYB status: queries Sumsub for the applicant's current detail directly,
 * instead of waiting for the applicantReviewed webhook. Used to manually backfill the local status
 * when the webhook was missed/failed to process (the admin panel's "Refresh KYB" button). When
 * reviewStatus isn't yet completed (no final result), returns as-is without changing local state.
 */
async function refreshKybStatus(clientId, env) {
  const client = await companyClientPersist.getClient(clientId);
  if (!client) throw new Error(`company client not found: ${clientId}`);
  if (!client.sumsub_applicant_id) throw new Error('client has no sumsub_applicant_id yet');

  const applicant = await applicantService.getApplicant(client.sumsub_applicant_id, env || client.env);
  const review = applicant?.review;
  if (review?.reviewStatus !== 'completed') {
    console.log(`[Company Client] KYB 尚未出最终结果 (clientId=${clientId}, reviewStatus=${review?.reviewStatus || 'unknown'})`);
    return client;
  }

  const reviewAnswer = review?.reviewResult?.reviewAnswer;
  const kybStatus = reviewAnswer === 'GREEN' ? 'approved' : 'rejected';
  const updated = await companyClientPersist.updateKybStatus(client.sumsub_applicant_id, kybStatus);
  console.log(`[Company Client] KYB 状态已手动刷新 (clientId=${clientId}, kybStatus=${kybStatus})`);
  return updated || client;
}

module.exports = {
  createClient,
  ingestCompanyClient,
  lookupApplicant,
  importClient,
  listClients,
  getClient,
  refreshKybStatus,
  updateClient,
  deleteClient,
  addVaultBinding,
  bindVaultAddressesFromCache,
  listVaultBindings,
  deleteVaultBinding,
  handleApplicantReviewedWebhook,
  handleVaultAssetAddedWebhook,
};
