'use strict';
/**
 * 出金/入金 Travel Rule · onHold 自动补救协调器（原 Unhosted Wallet 钱包所有权验证协调器，
 * 2026-08-08 先扩展为覆盖任意 onHold 原因，同日再扩展为覆盖入金自主发起（After Deposit）场景，
 * 见下方"触发范围"说明）。
 * Outbound/inbound Travel Rule · onHold auto-remediation coordinator (originally the Unhosted
 * Wallet ownership-verification coordinator; extended 2026-08-08 to cover any onHold reason, then
 * extended again the same day to cover the inbound self-initiated "After Deposit" scenario — see
 * the "trigger scope" note below).
 *
 * 官方 Unhosted Wallet 流程（见 https://docs.sumsub.com/docs/unhosted-wallet-verification）：
 * 出金 TR 提交后，Sumsub 自动执行 VASP Attribution；未识别到对方 VASP 时判定为 Unhosted Wallet，
 * 交易转入 applicantKytOnHold，需生成外部 WebSDK 验证链接发给发送方（我方客户）证明其对收款钱包
 * 的所有权。验证结果最终仍以 applicantKytTxnApproved/Rejected 收尾——这两个结果已由
 * freeze-coordinator-service.js / company-outbound-service.js 处理，本文件不重复处理。
 * Official Unhosted Wallet flow (see https://docs.sumsub.com/docs/unhosted-wallet-verification):
 * after an outbound TR is submitted, Sumsub automatically runs VASP Attribution; when no
 * counterparty VASP is identified, the wallet is judged unhosted and the transaction moves to
 * applicantKytOnHold — an external WebSDK verification link must be generated and sent to the
 * sender (our own client) to prove ownership of the receiving wallet. The eventual verification
 * outcome still lands as applicantKytTxnApproved/Rejected, both of which are already handled by
 * freeze-coordinator-service.js / company-outbound-service.js — this file does not duplicate that.
 *
 * 触发范围（2026-08-08 用户确认扩大）：不再要求交易被标记为 Unhosted Wallet 才处理——只要
 * onHold 交易的发起人能反查到是已登记的本公司客户（不管这笔交易当初是从"直接提交"面板、
 * "公司出金自动化"、还是其它入口提交的，onHold webhook 本身不带这个信息，只能靠身份反查），
 * 就自动尝试生成一个 WebSDK 链接发给该客户的通知邮箱。以前只有打了 Unhosted Wallet 标签的
 * 交易才处理、且找不到待处理 action 时直接放弃；现在改为"能识别出客户就一定会尝试"，且
 * 分两级尝试：
 *   1. 优先按 Sumsub 官方 Unhosted Wallet 验证流程，用交易挂的 applicantAction 生成一个绑定
 *      该 action 的 WebSDK 链接（paymentSource 场景）；
 *   2. 找不到可用的 applicantAction（说明 onHold 不是"需要客户补交钱包归属验证"这类场景，
 *      而是 Sumsub 需要发起人重新确认/补充交易信息等其它原因）时，退回直接调用 Travel Rule
 *      SDK 初始化接口（POST /resources/tr/sdk/init，与出金分支2用的是同一个接口）生成一个
 *      通用确认链接。
 * 两条路径生成的链接都会自动发邮件给解析到的收件人，不再需要合规人员手动去卡片2.5点"生成
 * WebSDK"——但卡片2.5的手动按钮本身完全不受影响，仍然可以随时用来重新生成/补发。
 * Trigger scope (widened 2026-08-08 per user confirmation): no longer requires the transaction to
 * be tagged Unhosted Wallet — as soon as an onHold transaction's sender can be resolved back to a
 * registered company client (regardless of which entry point originally submitted it — the "直接
 * 提交"/direct-submit panel, the "公司出金自动化"/company-outbound automation, or anything else;
 * the onHold webhook itself carries no such provenance, identity reverse-lookup is the only way),
 * a WebSDK link is automatically attempted and emailed to that client's notification address.
 * Previously only Unhosted-Wallet-tagged transactions were handled, and it gave up outright when no
 * pending action was found; now "identify the client => always attempt something," via two tiers:
 *   1. Prefer the official Unhosted Wallet verification flow: use the transaction's pending
 *      applicantAction to generate a WebSDK link tied to that action (the paymentSource scenario).
 *   2. When no usable applicantAction is found (meaning the hold isn't a "client needs to complete
 *      wallet-ownership verification" case, but some other reason Sumsub wants the sender to
 *      re-confirm/supply transaction info for), falls back to calling the Travel Rule SDK
 *      initialization endpoint directly (POST /resources/tr/sdk/init, the same one outbound Branch 2
 *      uses) to generate a generic confirmation link.
 * Either path's resulting link is automatically emailed to the resolved recipient — compliance
 * staff no longer need to manually click "Generate WebSDK" on card 2.5 for this to happen — though
 * that manual button is completely unaffected and still available to regenerate/resend anytime.
 *
 * 入金范围（2026-08-08 用户确认扩大）：只处理"After Deposit"自主发起的入金（未命中对手方 VASP
 * 主动发起的预检记录时，fireblocks-transaction-service.js 走的兜底流程）——不处理对手方 VASP
 * 主动发起的入金预检（travel_rule_incoming_requests 表里有对应记录的场景），那类交易已由
 * incoming-transfer-service.js 的 handleOnHold() 单独处理（只更新数据库状态，不生成链接/不发
 * 邮件——语义上也不需要，预检场景等的是对方 VASP 确认，不是我方客户补验证）。判断依据：按
 * kytTxnId 查 travel_rule_incoming_requests 是否存在，存在就跳过。
 * Inbound scope (widened 2026-08-08 per user confirmation): only handles the self-initiated "After
 * Deposit" inbound flow (the fallback path fireblocks-transaction-service.js takes when no
 * counterparty-VASP-initiated precheck record matches) — does NOT handle inbound prechecks actively
 * initiated by the counterparty VASP (scenarios where a matching row exists in
 * travel_rule_incoming_requests); those are already handled separately by
 * incoming-transfer-service.js's handleOnHold() (which only updates a DB status, never generates a
 * link or sends an email — nor should it: a precheck is waiting on the counterparty VASP to confirm,
 * not on our own client to complete verification). Determined by checking whether the kytTxnId
 * exists in travel_rule_incoming_requests — if it does, this is skipped.
 *
 * 收件人解析（resolveRecipient()）依次尝试，命中第一条即用（已登记客户的配置邮箱优先，
 * DEFAULT_NOTIFY_EMAIL 仅作最后兜底）：
 * Recipient resolution (resolveRecipient()) tries in order, using the first hit (a registered
 * client's configured email first, DEFAULT_NOTIFY_EMAIL only as the very last fallback):
 *   1. 出金自动化场景1（本公司客户）：automation-event-persistence-service.getByTrTxnId() → company_client_id → notify_email
 *   2. 任意入口提交、发起人是已登记本公司客户：按 KYT 交易详情里的 externalUserId 反查
 *      travel_rule_company_clients → notify_email（入金时 applicant 即收款地址命中的登记客户）
 *   2. Submitted via any entry point, applicant is a registered company client: reverse-looks-up
 *      travel_rule_company_clients by the externalUserId on the KYT transaction detail -> notify_email
 *      (for inbound, the applicant is the registered client matched by the receiving address)
 *   2b. 入金：按 fbTxn 的收款地址 + workspace 重新匹配登记客户（applicant 未复用登记身份时的兜底）
 *   2b. Inbound: re-matches the registered client by fbTxn's receiving address + workspace (fallback
 *       for when the applicant didn't reuse the registered identity)
 *   3. 通用分支1/2：fb-transaction-persistence-service.findByTrTxnId() → user_email，但仅当它是
 *      customerRefId 里带的邮箱（不等于 DEFAULT_NOTIFY_EMAIL）才采用
 *   3. Generic Branch 1/2: fb-transaction-persistence-service.findByTrTxnId() → user_email, used only
 *      when it is the email carried in customerRefId (i.e. not equal to DEFAULT_NOTIFY_EMAIL)
 *   4. config.mail.defaultNotifyEmail（DEFAULT_NOTIFY_EMAIL）
 * 四条都查不到时静默放弃发送（只 console.warn），不影响 webhook 主流程。
 * Silently gives up sending (console.warn only) when none of the three hit — never affects the
 * webhook's main flow.
 *
 * 去重：除了原有的进程内存 Set（服务重启即丢失），新增一层持久化去重——发送前查
 * travel_rule_status_events 是否已有这个 kytTxnId 的 websdk_link 记录（不管是这里自动生成的、
 * 还是合规人员手动点卡片2.5生成的），有就跳过，避免 Sumsub webhook 重推 + 服务重启窗口期内
 * 重复发信。
 * Deduplication: besides the original in-process Set (lost on restart), a persistent layer was
 * added — before sending, checks whether travel_rule_status_events already has a websdk_link row
 * for this kytTxnId (whether generated automatically here, or manually via card 2.5's button); if
 * so, skips — avoiding duplicate emails from Sumsub webhook retries during a restart window.
 */
const config                  = require('../config');
const trService              = require('./travel-rule-service');
const notify                  = require('./notification-service');
const automationEventPersist  = require('./automation-event-persistence-service');
const companyClientPersist    = require('./company-client-persistence-service');
const fbTxnPersist            = require('./fb-transaction-persistence-service');
const trStatusEvents          = require('./tr-status-event-service');
const levelSettings           = require('./level-settings-service');

// 已处理过的 kytTxnId（同一进程生命周期内的快速去重，避免每次 webhook 重发都重新走一遍查询/生成流程）。
// 纯内存，服务重启即丢失——重启窗口期内的重复发送由下面的持久化去重（travel_rule_status_events）兜底。
// kytTxnIds already handled (fast in-process dedup within one process's lifetime, avoiding a full
// re-query/re-generate cycle on every webhook retry). Plain in-memory, lost on restart — duplicate
// sends across a restart window are caught by the persistent dedup check (travel_rule_status_events) below.
const handledKytTxnIds = new Set();

/** 解析 onHold 通知邮件的收件人（姓名 + 邮箱），依次尝试三条路径，见文件头注释 */
/** Resolves the onHold notification email's recipient (name + email), trying three paths in order — see file header comment */
async function resolveRecipient(kytTxnId, externalUserId) {
  try {
    const event = await automationEventPersist.getByTrTxnId(kytTxnId);
    if (event?.company_client_id) {
      const client = await companyClientPersist.getClient(event.company_client_id);
      if (client?.notify_email) return { email: client.notify_email, name: client.company_info?.companyName };
    }
  } catch (e) {
    console.warn(`[onHold Remediation] 查询公司客户收件人失败 (kytTxnId=${kytTxnId}):`, e.message);
  }

  // 任意入口提交、发起人是已登记本公司客户：按 externalUserId 反查本公司客户表，用其配置的
  // notify_email。放在 fbTxn.user_email 之前——后者落库时已混入 DEFAULT_NOTIFY_EMAIL，不能让它
  // 抢在已登记客户自己的配置邮箱之前命中
  // Submitted via any entry point, applicant is a registered company client: reverse-looks-up the
  // company client table by externalUserId and uses its configured notify_email. Placed before
  // fbTxn.user_email — that value has DEFAULT_NOTIFY_EMAIL mixed in when persisted, and must not
  // pre-empt the registered client's own configured email
  if (externalUserId) {
    const client = await companyClientPersist.findClientByExternalUserId(externalUserId);
    if (client?.notify_email) return { email: client.notify_email, name: client.company_info?.companyName };
  }

  // 通用分支1/2场景：命中的只是 fbTxn 记录，不是已登记公司客户，没有可信的姓名来源可用——
  // name 不填，邮件模板统一显示 "Customer"，不使用 fbTxn.user_id（内部标识，不是姓名）。
  // 仅采用 customerRefId 带来的邮箱；等于默认邮箱的留给下面最后一步统一兜底
  // Generic Branch 1/2 scenario: only an fbTxn record is matched, not a registered company client
  // — no trustworthy name source is available; name is left unset so the email template uniformly
  // shows "Customer", instead of fbTxn.user_id (an internal identifier, not a name). Only an email
  // that came from customerRefId is used; one equal to the default email is left to the final
  // fallback below
  const defaultEmail = config.mail?.defaultNotifyEmail || null;
  const fbTxn = await fbTxnPersist.findByTrTxnId(kytTxnId);

  // 入金：applicant 的 externalUserId 只有在收款地址命中的登记客户已有 sumsub_applicant_id 时才会
  // 复用其 external_user_id（见 fireblocks-transaction-service.js 入金 Step 0），否则 applicant 是
  // 临时身份，上面按 externalUserId 反查必然落空。这里直接按收款地址（fbTxn.to_wallet）+ workspace
  // 重新匹配登记客户，与入金 Step 0 同一个 findClientByVaultOrAddress()，保证入金总能找到绑定的邮箱。
  // Inbound: the applicant's externalUserId only reuses the registered client's external_user_id when
  // that client already has a sumsub_applicant_id (see inbound Step 0 in
  // fireblocks-transaction-service.js); otherwise the applicant is a throwaway identity and the
  // externalUserId lookup above necessarily misses. Re-matches the registered client directly by the
  // receiving address (fbTxn.to_wallet) + workspace here, via the same findClientByVaultOrAddress()
  // as inbound Step 0 — so inbound always finds its bound mailbox.
  if (fbTxn?.direction === 'in' && fbTxn.workspace_id && fbTxn.to_wallet) {
    const client = await companyClientPersist.findClientByVaultOrAddress(fbTxn.workspace_id, null, fbTxn.to_wallet);
    if (client?.notify_email) return { email: client.notify_email, name: client.company_info?.companyName };
  }

  if (fbTxn?.user_email && fbTxn.user_email !== defaultEmail) return { email: fbTxn.user_email, name: undefined };

  // 最后兜底：DEFAULT_NOTIFY_EMAIL
  // Last fallback: DEFAULT_NOTIFY_EMAIL
  if (defaultEmail) return { email: defaultEmail, name: undefined };

  return null;
}

/** 已有该 kytTxnId 的 websdk_link 记录（不管自动/手动生成）时返回 true，供发送前去重判断 */
/** Returns true when a websdk_link record already exists for this kytTxnId (whether auto- or manually-generated), used as the pre-send dedup check */
async function alreadySentWebSdkLink(kytTxnId) {
  try {
    const history = await trStatusEvents.listByTxn({ kytTxnId });
    return history.some(e => e.event_type === 'websdk_link');
  } catch (e) {
    console.warn(`[onHold Remediation] 查询状态历史失败 (kytTxnId=${kytTxnId}):`, e.message);
    return false; // 查询失败时按"未发送过"处理，宁可极少数情况下重复发一次，也不要因为查询故障永久卡住不发
                  // On query failure, treat as "not sent yet" — better to occasionally double-send than to permanently block sending due to a query glitch
  }
}

/**
 * 尝试走官方 Unhosted Wallet 验证流程：用交易挂的 applicantAction 生成一个绑定该 action 的
 * WebSDK 链接。找不到可用 action、action 已完成、或缺 levelName 时返回 null（调用方据此决定是否
 * 退回 SDK Init 兜底），只有真正的 API 调用异常才会向上抛。
 * Attempts the official Unhosted Wallet verification flow: uses the transaction's pending
 * applicantAction to generate a WebSDK link tied to that action. Returns null when no usable action
 * is found, the action is already completed, or levelName is missing (the caller decides whether to
 * fall back to the SDK Init path based on this) — only a genuine API call failure throws.
 */
async function tryActionBasedLink(record, kytTxnId, envName) {
  const applicantActionId = record.scoringResult?.applicantActions?.[0]?.applicantActionId;
  const externalActionId  = record.scoringResult?.applicantActions?.[0]?.externalActionId;
  if (!applicantActionId) return null;

  const action = await trService.getApplicantAction(applicantActionId, envName);
  if (action?.review?.reviewStatus === 'completed') {
    console.log(`[onHold Remediation] Action 已完成验证，本次 onHold 另有原因，不生成新链接 (kytTxnId=${kytTxnId})`);
    return { skip: true }; // 明确信号：这不是"没找到"，是"已经不需要了"，调用方不应再退回 SDK Init 兜底
                            // An explicit signal: this isn't "not found", it's "no longer needed" — the caller should not fall back to the SDK Init path
  }

  const levelName      = action?.review?.levelName;
  const externalUserId = record.externalUserId;
  if (!levelName || !externalUserId) return null;

  const linkData = await trService.generateWebSDKLink({ levelName, externalUserId, externalActionId }, envName);
  return { url: linkData.url, template: 'walletVerification' };
}

/**
 * 兜底：直接调用 Travel Rule SDK 初始化接口（POST /resources/tr/sdk/init，与出金分支2用的
 * 同一个接口）生成一个通用确认链接——用在 tryActionBasedLink() 判定不适用（没有待处理 action，
 * 说明 onHold 不是钱包归属权验证场景）的情况。
 * Fallback: directly calls the Travel Rule SDK initialization endpoint (POST
 * /resources/tr/sdk/init, the same one outbound Branch 2 uses) to generate a generic confirmation
 * link — used when tryActionBasedLink() determines it doesn't apply (no pending action found,
 * meaning the hold isn't a wallet-ownership-verification case).
 */
async function trySdkInitLink(record, envName) {
  const externalUserId = record.externalUserId;
  if (!externalUserId) return null;

  // direction 跟随交易本身（'out' | 'in'），不再写死 'out'——record.data.applicant 在两种方向下
  // 语义都是"这条 KYT 记录里被提交为 applicant 的一方"，出金是我方发送方、入金是我方收款方
  // （见 fireblocks-transaction-service.js 入金 Step 0：命中本公司客户时复用其 external_user_id
  // 作为 applicant），所以 fromWallet/toWallet 直接取 applicant/counterparty 的钱包地址、不用按
  // 方向再做一次映射，仍然正确。
  // direction now follows the transaction itself ('out' | 'in') instead of being hardcoded 'out' —
  // record.data.applicant means the same thing in both directions ("whichever side this KYT record
  // was submitted as the applicant"): our own sender for outbound, our own receiver for inbound (see
  // Step 0 of fireblocks-transaction-service.js's inbound flow, which reuses the matched company
  // client's external_user_id as the applicant when there's a hit) — so fromWallet/toWallet can keep
  // reading straight from applicant/counterparty without any direction-dependent remapping and stay
  // correct either way.
  const direction = record.data?.info?.direction || 'out';
  const txnInfo = {
    txnId       : record.data?.txnId,
    fromWallet  : record.data?.applicant?.paymentMethod?.accountId,
    toWallet    : record.data?.counterparty?.paymentMethod?.accountId,
    amount      : record.data?.info?.amount,
    currencyCode: record.data?.info?.currencyCode,
    cryptoChain : record.data?.info?.cryptoParams?.cryptoChain,
    direction,
    levelName   : await levelSettings.getTrLevelName(),
  };
  const tokenData = await trService.initWebSDKToken(externalUserId, txnInfo, envName);
  const url = trService.resolveSdkUrl(tokenData, direction);
  if (!url) return null;
  return { url, template: 'transaction' };
}

/**
 * Sumsub Webhook: applicantKytOnHold。触发范围见文件头注释——不再局限于 Unhosted Wallet 场景，
 * 只要能把这笔 onHold 交易的发起人反查到已登记的本公司客户，就自动尝试生成并发送 WebSDK 链接。
 * 其余 on-hold 场景（如入金预检交叉核对）均由既有的 incomingTransfer.handleOnHold /
 * freezeCoordinator.handleTrStatusChange 并列处理，互不干扰。
 *
 * Sumsub webhook: applicantKytOnHold. Trigger scope per the file header comment — no longer limited
 * to the Unhosted Wallet scenario; as soon as this onHold transaction's sender can be reverse-looked
 * up to a registered company client, a WebSDK link is automatically attempted and sent. Other
 * on-hold scenarios (e.g. inbound precheck cross-validation) are handled in parallel by the existing
 * incomingTransfer.handleOnHold / freezeCoordinator.handleTrStatusChange, without interference.
 */
async function handleOnHold(payload, envName) {
  const kytTxnId = payload.kytTxnId;
  if (!kytTxnId || handledKytTxnIds.has(kytTxnId)) return;

  let record;
  try {
    record = await trService.getKytTransaction(kytTxnId, envName);
  } catch (e) {
    console.warn(`[onHold Remediation] 获取交易详情失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
    return;
  }

  const direction = record?.data?.info?.direction;
  if (direction !== 'out' && direction !== 'in') return; // 方向不明，不属于本场景 / direction unknown, out of scope

  // 2026-09-23：这里原本有一道排除——若 kytTxnId 存在于 travel_rule_incoming_requests（F-19
  // 对手方预检表），就跳过本补救流程，理由是"预检场景不需要我方客户补交钱包归属验证"。
  // F-19 已整体停用（见 fireblocks-transaction-service.js 入金段），入金 on-hold 此后必然来自
  // 我方 After Deposit 自主提交，正是本流程该处理的场景，因此该排除条件移除。
  // 注：这道排除此前还有副作用——被误登记进预检表的我方自己的记录同样会命中它，导致本该发出的
  // 补救链接/邮件被静默压制。
  // 2026-09-23: an exclusion used to sit here — if the kytTxnId existed in
  // travel_rule_incoming_requests (the F-19 counterparty precheck table), this remediation was
  // skipped on the grounds that "a precheck needs no wallet-ownership verification from our
  // client." F-19 has been retired entirely (see the inbound section of
  // fireblocks-transaction-service.js), so an inbound on-hold is now always our own After Deposit
  // submission — exactly what this flow is for — and the exclusion is gone. Note it also had a side
  // effect: our own records that had been misregistered into that table matched it too, silently
  // suppressing remediation links/emails that should have been sent.

  const recipient = await resolveRecipient(kytTxnId, record.externalUserId);
  if (!recipient?.email) {
    console.warn(`[onHold Remediation] 未找到可用通知邮箱（发起人不是已登记本公司客户，或未配置通知邮箱），跳过 (kytTxnId=${kytTxnId})`);
    handledKytTxnIds.add(kytTxnId); // 已尝试处理过，避免每次 webhook 重发都重新查一遍
    return;
  }

  if (await alreadySentWebSdkLink(kytTxnId)) {
    console.log(`[onHold Remediation] 已存在该交易的 WebSDK 链接记录（自动或手动生成过），跳过重复发送 (kytTxnId=${kytTxnId})`);
    handledKytTxnIds.add(kytTxnId);
    return;
  }

  let linkResult = null;
  try {
    const actionResult = await tryActionBasedLink(record, kytTxnId, envName);
    if (actionResult?.skip) { handledKytTxnIds.add(kytTxnId); return; } // action 已完成验证，onHold 另有原因，不生成任何链接
    linkResult = actionResult;
  } catch (e) {
    console.warn(`[onHold Remediation] 生成 Action 关联链接失败，尝试退回 SDK Init 兜底 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }

  if (!linkResult) {
    try {
      linkResult = await trySdkInitLink(record, envName);
    } catch (e) {
      console.warn(`[onHold Remediation] SDK Init 兜底生成链接也失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
    }
  }

  if (!linkResult) {
    console.warn(`[onHold Remediation] 两种方式均未能生成 WebSDK 链接，放弃本次自动通知 (kytTxnId=${kytTxnId})`);
    handledKytTxnIds.add(kytTxnId);
    return;
  }

  const txnInfoForEmail = {
    amount      : record.data?.info?.amount,
    currencyCode: record.data?.info?.currencyCode,
    // applicant/counterparty 的语义随方向不同：出金 applicant=我方发送方、counterparty=对方接收方；
    // 入金 applicant=我方收款方（命中的登记客户）、counterparty=外部发送方（见 travel-rule.service.js
    // 的 createInboundTravelRule()）。邮件里的 Sending/Receiving Wallet 是按真实资金流向标注的，
    // 入金时必须互换，否则会把客户自己的收款地址标成 Sending Wallet、把需要验证的外部发送方
    // 地址标成 Receiving Wallet。
    // applicant/counterparty mean different things per direction: outbound applicant = our sender,
    // counterparty = the external receiver; inbound applicant = our receiver (the matched registered
    // client), counterparty = the external sender (see createInboundTravelRule() in
    // travel-rule.service.js). The email's Sending/Receiving Wallet labels follow the real flow of
    // funds, so inbound must swap them — otherwise the client's own receiving address is labeled
    // Sending Wallet and the external sender address that needs verifying is labeled Receiving.
    fromWallet  : direction === 'in' ? record.data?.counterparty?.paymentMethod?.accountId : record.data?.applicant?.paymentMethod?.accountId,
    toWallet    : direction === 'in' ? record.data?.applicant?.paymentMethod?.accountId    : record.data?.counterparty?.paymentMethod?.accountId,
    txnId       : record.data?.txnId,
    // direction 跟随交易本身，供 sendWalletVerificationEmail() 渲染正确的 Inbound/Outbound 文案
    // （此前这里没传，该方法内部硬编码成了 Outbound，入金 onHold 场景会发出方向错误的邮件）
    // direction follows the transaction itself, so sendWalletVerificationEmail() renders the
    // correct Inbound/Outbound copy (previously omitted here, and the method hardcoded Outbound
    // internally — inbound onHold cases sent emails with the wrong direction)
    direction   : direction,
  };

  // action-based 链接用"钱包归属权验证"专用模板；SDK Init 兜底用通用"确认交易"模板——
  // 兜底场景不一定是钱包归属权问题，用错模板会让客户看到不符合实情的文案
  // The action-based link uses the wallet-ownership-verification-specific template; the SDK Init
  // fallback uses the generic "confirm transaction" template — the fallback scenario isn't
  // necessarily a wallet-ownership issue, using the wrong template would show the client wording
  // that doesn't match reality
  //
  // 发信这一步单独包 try/catch，不再让异常直接抛到最外层 webhook 处理器（此前的漏洞：一旦
  // notify.send*Email() 失败——SMTP 抖动、达到发信配额等——异常会一路冒泡到 tr-routes.js 顶层
  // 的 catch-all，导致本函数"半途而废"：链接其实已经生成了，但既不写状态历史、也不标记已处理，
  // 下次同一个 webhook 重推时会完整重跑一遍，重复调用 Sumsub 生成新链接 API，且合规人员在状态
  // 历史里完全看不到"系统试过但没发出去"这件事）。现在不管发信成功与否，链接生成后都立刻记录到
  // travel_rule_status_events（带 emailSent/emailError 字段），并标记为已处理——发信失败时不会
  // 自动重试（避免无限重新生成链接），但记录是可查的，合规人员可以直接用卡片2.5的手动按钮或
  // 记录里的链接补发。
  // The email-sending step is now wrapped in its own try/catch, so an exception no longer bubbles
  // all the way up to tr-routes.js's top-level catch-all (the previous bug: if
  // notify.send*Email() failed — SMTP hiccup, hitting a send quota, etc. — the exception would
  // propagate out, leaving this function half-finished: the link had already been generated, but
  // neither written to the status history nor marked as handled, so the next redelivery of the same
  // webhook would fully re-run, calling Sumsub's link-generation API again, and compliance staff
  // would have zero visibility that "the system tried but the email never went out"). Now,
  // regardless of whether the send succeeds, the link is recorded to travel_rule_status_events
  // immediately after being generated (with emailSent/emailError fields), and marked handled — a
  // failed send is not auto-retried (to avoid endlessly regenerating links), but the record is
  // queryable, and compliance staff can resend via card 2.5's manual button or the link in the record.
  let emailSent = false;
  let emailError = null;
  try {
    if (linkResult.template === 'walletVerification') {
      await notify.sendWalletVerificationEmail({ toEmail: recipient.email, toName: recipient.name, sdkUrl: linkResult.url, txnInfo: txnInfoForEmail });
    } else {
      await notify.sendTransactionEmail({ toEmail: recipient.email, toName: recipient.name, sdkUrl: linkResult.url, txnInfo: txnInfoForEmail });
    }
    emailSent = true;
  } catch (e) {
    emailError = e?.response?.data || e.message;
    console.error(`[onHold Remediation] 链接已生成但邮件发送失败，需人工核实/补发 (kytTxnId=${kytTxnId}, url=${linkResult.url}):`, emailError);
  }

  await trStatusEvents.record({
    kytTxnId, txnId: record.data?.txnId, env: envName,
    eventType: 'websdk_link',
    rawPayload: { url: linkResult.url, viaAction: linkResult.template === 'walletVerification', auto: true, emailTo: recipient.email, emailSent, emailError },
  });

  // 命中公司出金自动化场景时，把监控面板的 tr_outcome 推进为 on_hold（复用既有更新函数，
  // 前端 renderCompanyAutomationEvents 已支持 on_hold 徽标，无需新增任何前端代码；对本次新覆盖的
  // "直接提交"等场景是无操作——那些交易在 travel_rule_automation_events 里本来就没有对应行）
  // When this matches the company-outbound automation scenario, advances the monitoring panel's
  // tr_outcome to on_hold (reusing the existing update function — the frontend's
  // renderCompanyAutomationEvents already supports the on_hold badge, no new frontend code needed;
  // for the newly-covered "direct submit" etc. scenarios this is a no-op — those transactions never
  // had a corresponding row in travel_rule_automation_events to begin with)
  await automationEventPersist.updateOutcomeByTrTxnId(kytTxnId, { trOutcome: 'on_hold' });

  handledKytTxnIds.add(kytTxnId);
  if (emailSent) {
    console.log(`[onHold Remediation] WebSDK 链接已发送 (kytTxnId=${kytTxnId}, to=${recipient.email}, via=${linkResult.template})`);
  } else {
    console.warn(`[onHold Remediation] 链接已生成但发信失败，已记录到状态历史供人工核对/补发 (kytTxnId=${kytTxnId})`);
  }
}

module.exports = { handleOnHold };
