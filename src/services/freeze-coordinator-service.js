'use strict';
/**
 * Travel Rule 状态变更 → Fireblocks 冻结/解冻联动。
 * Travel Rule status change → Fireblocks freeze/unfreeze coordination.
 *
 * 实际的冻结/解冻决策逻辑已抽取到 modules/src/freeze-coordination（可独立发布为 npm 包，
 * 存储/事件日志通过依赖注入，不内置任何具体实现）。本文件把项目自己的 freeze-store.js
 * （进程内 Map）和 fb-event-log.js（前端事件面板）接入该模块。
 * The actual freeze/unfreeze decision logic now lives in modules/src/freeze-coordination
 * (publishable as a standalone npm package; storage/event-log are injected dependencies with no
 * built-in implementation). This file wires this project's own freeze-store.js (in-process Map)
 * and fb-event-log.js (frontend event panel) into that module.
 */
const { FreezeCoordinationModule } = require('../../modules');
const fbClient = require('./fireblocks-client');
const freezeStore = require('./freeze-store');
const fbEventLog = require('./fb-event-log');
const fbTxnPersist = require('./fb-transaction-persistence-service');
const inboundFreezePersist = require('./inbound-freeze-persistence-service');
const trService = require('./travel-rule-service');
const { resolvePendingEntry } = require('./pending-store-utils');

// 将冻结/解冻状态回写到对应的 Fireblocks 事件日志条目，供前端事件面板展示；
// 同时（best-effort，不 await）同步到数据库，让持久化的交易记录反映最新冻结状态。
// 除了 fb-transaction-persistence-service（每笔交易的完整历史快照）之外，还要同步一份到
// inbound-freeze-persistence-service（当前活跃冻结工作队列）——后者是 freeze-store.js 内存 Map
// 的持久化影子，供应用重启后重新加载，见 src/index.js 的启动流程。
// Write the freeze/unfreeze status back to the corresponding Fireblocks event log entry, for the
// frontend event panel to display; also (best-effort, not awaited) sync it to the database so the
// persisted transaction record reflects the latest freeze state. Besides
// fb-transaction-persistence-service (the full historical snapshot per transaction), also mirror
// it to inbound-freeze-persistence-service (the active freeze work queue) — the latter is the
// persistent shadow of freeze-store.js's in-memory Map, reloaded on app startup, see the startup
// flow in src/index.js.
function syncFbEventLog(fbTxnId, updates) {
  const event = fbEventLog.find((e) => e.txnInfo?.txnId === fbTxnId);
  if (event) Object.assign(event, updates);
  fbTxnPersist.updateFreezeState(fbTxnId, updates);

  if (updates.frozen === false)   inboundFreezePersist.markUnfrozen(fbTxnId);
  if (updates.trOnHold)           inboundFreezePersist.markOnHold(fbTxnId);
  if (updates.trRejected)         inboundFreezePersist.markRejected(fbTxnId);
}

// 按冻结记录里保存的 workspaceId 动态解析对应 Fireblocks 客户端（多 workspace 支持）；
// workspaceId 为空时 fbClient.getService(undefined) 回退到默认单 workspace 凭证。
// Dynamically resolves the matching Fireblocks client by the workspaceId saved on the freeze
// record (multi-workspace support); when workspaceId is empty, fbClient.getService(undefined)
// falls back to the default single-workspace credentials.
const { service } = FreezeCoordinationModule.forRoot({
  resolveFireblocks: (workspaceId) => (fbClient.isConfigured(workspaceId) ? fbClient.getService(workspaceId) : null),
  store: freezeStore,
  onStatusSync: syncFbEventLog,
});

async function handleTrStatusChange(payload) {
  return service.handleTrStatusChange(payload);
}

/**
 * 记录入金 Travel Rule 交易的 travelRuleInfo.status 子状态（官方文档
 * https://docs.sumsub.com/docs/statuses-lifecycle-and-outcomes#travel-rule-transaction-statuses ，
 * 对应 applicantKytTxnApproved/Rejected/OnHold/AwaitingUser 四类 webhook）：
 *   completed                      → ✅ 可以入账，正常处理
 *   counterpartyMismatchedData     → ❌ 不可入账，调查差异，联系对手方或用户
 *   counterpartyVaspNotFound       → ❌ 不可入账，退回资金，通知用户
 *   counterpartyVaspNotReachable   → ❌ 不可入账，按回退流程处理
 *   awaitingCounterparty           → ⏳ 暂缓入账，等待对手方响应
 *   counterpartyVaspGeneralDecline → ❌ 不可入账，按合规流程处理
 * 这个字段不在 webhook payload 本身里，需要额外查一次交易详情（GET /resources/kyt/txns/{id}/one）
 * 才能拿到，因此只在这笔交易命中我们自己 freezeStore 里追踪的入金 After-Deposit 冻结记录时才查
 * （出金、或未被本系统追踪的记录直接跳过，不发多余请求）。
 *
 * 重要澄清（2026-08-08 与用户确认）："能不能入账"在这套系统里就是"能不能解冻"——入金交易在
 * 提交 TR 的那一刻就已经默认冻结（见 fireblocks-transaction-service.js 步骤3），从来没有一个
 * 独立的"要不要冻结"的决策点。而这 6 种子状态各自对应的 webhook 类型，本来就已经在
 * handleTrStatusChange() 里被正确处理：
 *   completed（✅，对应 applicantKytTxnApproved）→ 已经自动解冻
 *   其余 5 种 ❌/⏳（对应 applicantKytTxnRejected / applicantKytOnHold / applicantKytTxnAwaitingUser）
 *     → 本来就保持冻结不动，不需要、也不会再触发一次额外的"冻结"动作
 * 也就是说这 6 种状态的资金处理结果，在本函数存在之前就已经被现有逻辑正确处理了。
 * 本函数只负责把"具体是哪一种子状态、对应文档里建议的后续操作是什么"记录下来同步给前端展示
 * （比如 ❌ counterpartyVaspNotFound 对应"退回资金，通知用户"这类业务动作，不是 Fireblocks
 * 冻结/解冻本身），纯展示，不做、也不需要做任何额外的冻结/解冻调用。
 *
 * Records the sub-status of an inbound Travel Rule transaction's travelRuleInfo.status (see the
 * official doc above; corresponds to the applicantKytTxnApproved/Rejected/OnHold/AwaitingUser
 * webhook family):
 *   completed                      → ✅ creditable, process normally
 *   counterpartyMismatchedData     → ❌ not creditable, investigate the discrepancy, contact the counterparty or user
 *   counterpartyVaspNotFound       → ❌ not creditable, return the funds, notify the user
 *   counterpartyVaspNotReachable   → ❌ not creditable, handle per the rollback process
 *   awaitingCounterparty           → ⏳ hold, waiting on the counterparty's response
 *   counterpartyVaspGeneralDecline → ❌ not creditable, handle per the compliance process
 * This field isn't in the webhook payload itself — it requires an extra transaction-detail fetch
 * (GET /resources/kyt/txns/{id}/one) — so it's only queried when the kytTxnId matches an inbound
 * After-Deposit freeze record we're actually tracking in our own freezeStore (outbound, or records
 * this system isn't tracking, are skipped outright, no wasted request).
 *
 * Important clarification (confirmed with the user, 2026-08-08): in this system, "creditable" means
 * "unfreezable" — an inbound transaction is frozen by default the moment its TR is submitted (see
 * Step 3 in fireblocks-transaction-service.js); there was never a separate "should we freeze"
 * decision point to begin with. The webhook type behind each of these 6 sub-statuses is already
 * correctly handled by handleTrStatusChange():
 *   completed (✅, maps to applicantKytTxnApproved) → already auto-unfrozen
 *   the other 5 ❌/⏳ statuses (map to applicantKytTxnRejected / applicantKytOnHold /
 *     applicantKytTxnAwaitingUser) → already stay frozen as-is, no additional "freeze" action is
 *     needed or ever triggered
 * In other words, the fund-handling outcome for all 6 statuses was already being handled correctly
 * by existing logic before this function existed. This function's sole job is recording which
 * specific sub-status occurred and surfacing the doc's recommended follow-up for display (e.g. ❌
 * counterpartyVaspNotFound → "return the funds, notify the user" is a business action, not a
 * Fireblocks freeze/unfreeze call itself) — purely informational, it makes and needs no additional
 * freeze/unfreeze call of its own.
 */
async function recordTravelRuleOutcome(payload, envName) {
  const kytTxnId = payload.kytTxnId;
  if (!kytTxnId) return;

  // 匹配优先级与 freeze-coordination.service.js 的 handleTrStatusChange() 保持一致：kytDataTxnId
  // （等价于我方 fbTxnId）直查 'fb:' key 最可靠，其次是已绑定的 kytTxnId key，最后才是可能被
  // 同一 applicantId 下别的交易覆盖的 'app:' 兜底 key。
  // Matching priority mirrors handleTrStatusChange() in freeze-coordination.service.js: a direct
  // lookup by kytDataTxnId (our own fbTxnId) against the 'fb:' key is most reliable, then the
  // already-bound kytTxnId key, and only last the 'app:' fallback key that another transaction
  // under the same applicantId could have clobbered.
  const entry = (payload.kytDataTxnId && freezeStore.get(`fb:${payload.kytDataTxnId}`))
    || freezeStore.get(kytTxnId)
    || (payload.applicantId && freezeStore.get(`app:${payload.applicantId}`));
  if (!entry) return; // 出金，或本系统未追踪的记录 / outbound, or a record this system isn't tracking

  try {
    const record = await trService.getKytTransaction(kytTxnId, envName);
    const travelRuleStatus = record?.travelRuleInfo?.status || null;
    if (!travelRuleStatus) return;
    entry.travelRuleStatus = travelRuleStatus;
    syncFbEventLog(entry.fbTxnId, { travelRuleStatus });
    console.log(`[Freeze Coordinator] Travel Rule 子状态已记录 (fbTxnId=${entry.fbTxnId}, kytTxnId=${kytTxnId}, travelRuleStatus=${travelRuleStatus})`);
  } catch (e) {
    console.warn(`[Freeze Coordinator] 查询 Travel Rule 子状态失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }
}

/**
 * Sumsub Webhook: applicantKytTxnCreated —— 把这笔已知的 kytTxnId 反向绑定到 freeze-store.js
 * 里对应的入金冻结记录上（补一个 sumsub_kytTxnId → entry 的直接 key）。
 *
 * 这是修复"同一 applicantId 同时有多笔入金都走 WebSDK 降级流程时，解冻会打在错误交易上"这一问题
 * 的关键一步：冻结发生的那一刻（fireblocks-transaction-service.js）大多数情况下还不知道 kytTxnId
 * （要等 WebSDK 里用户操作完成后才由 Sumsub 生成），当时只能靠 'app:{applicantId}' 兜底 key 登记，
 * 而这个 key 在同一 applicantId 下会被后一笔交易的冻结覆盖（Map.set 覆盖语义），导致
 * applicantKytTxnApproved 到达时经由这个 key 解析到错误的一笔。这里在 kytTxnId 刚变得可知的
 * 这一刻，把它与 freeze-store.js 里正确的那条冻结记录精确绑定（同一 applicantId 下有多条候选时，
 * 通过 pending-store-utils.js 的消歧逻辑，用交易详情里回显的外部 txnId 精确匹配），
 * 之后 applicantKytTxnApproved 就能通过这个新绑定的 kytTxnId key 直接命中，不再依赖
 * 会被覆盖的 applicantId 兜底 key。
 *
 * Sumsub webhook: applicantKytTxnCreated — retroactively binds this now-known kytTxnId to the
 * matching inbound freeze record in freeze-store.js (adding a direct sumsub_kytTxnId → entry key).
 *
 * This is the key step in fixing "the same applicantId has multiple deposits concurrently going
 * through the WebSDK fallback, and unfreezing ends up hitting the wrong transaction": at the moment
 * freezing happens (fireblocks-transaction-service.js), the kytTxnId is usually still unknown (only
 * generated by Sumsub once the user completes the WebSDK flow), so registration at that point can
 * only use the 'app:{applicantId}' fallback key — and that key gets overwritten (Map.set overwrite
 * semantics) by another transaction freezing under the same applicantId, so when
 * applicantKytTxnApproved later arrives and resolves via that key, it can hit the wrong transaction.
 * Here, the moment the kytTxnId becomes known, it's precisely bound to the correct freeze record in
 * freeze-store.js (when multiple candidates exist under the same applicantId, disambiguated via
 * pending-store-utils.js's logic, matching the transaction detail's echoed external txnId) — after
 * which applicantKytTxnApproved can resolve directly through this newly bound kytTxnId key, no
 * longer depending on the overwrite-prone applicantId fallback key.
 */
async function handleApplicantKytTxnCreatedWebhook(payload, envName) {
  const kytTxnId = payload.kytTxnId;
  // applicantId 不再作为进入本流程的前置条件——主路径靠 kytDataTxnId 直查即可定位，applicantId
  // 只在回退路径需要（由 resolvePendingEntry() 内部判断）
  // applicantId is no longer a precondition for entering this flow — the primary path locates the
  // entry via a direct kytDataTxnId lookup; applicantId is only needed on the fallback path, which
  // resolvePendingEntry() checks internally
  if (!kytTxnId) return;

  // 与 recordTravelRuleOutcome() 保持同一定位策略：payload.kytDataTxnId（我方 fbTxnId 的回显）
  // 直查 'fb:' key 最可靠，查不到才回退按 applicantId 收集候选消歧。此前本函数只走后者，与同文件
  // recordTravelRuleOutcome() 的优先级不一致；三个消费方现已统一走 resolvePendingEntry()。
  // Same lookup strategy as recordTravelRuleOutcome(): a direct 'fb:' key hit on
  // payload.kytDataTxnId (the echo of our own fbTxnId) is most reliable, falling back to
  // applicantId candidate-gathering + disambiguation only on a miss. This function previously used
  // only the latter, inconsistent with recordTravelRuleOutcome() in this same file; all three
  // consumers now share resolvePendingEntry().
  const entry = await resolvePendingEntry({
    payload, kytTxnId, envName,
    getByFbTxnId  : (fbTxnId) => {
      const found = freezeStore.get(`fb:${fbTxnId}`);
      // 与 findPendingByApplicantId() 的候选条件保持一致——仅接受仍冻结中、尚未绑定过 kytTxnId 的
      // 条目，避免 webhook 重推时重复绑定
      // Matches findPendingByApplicantId()'s candidate criteria — only accepts entries still frozen
      // and not yet bound to a kytTxnId, so a webhook redelivery doesn't re-bind
      return (found && found.frozen && !found.kytTxnId) ? found : null;
    },
    findCandidates: (id) => freezeStore.findPendingByApplicantId(id),
    getKytTransaction: trService.getKytTransaction,
    logLabel: 'Freeze Coordinator',
  });
  if (!entry) return; // 非本系统待处理的入金冻结记录，或多条候选无法消歧，忽略 / not a pending inbound freeze registered by this system, or ambiguous candidates that couldn't be resolved, ignore

  entry.kytTxnId = kytTxnId;
  freezeStore.set(kytTxnId, entry);
  console.log(`[Freeze Coordinator] 已绑定 kytTxnId 到冻结记录 (fbTxnId=${entry.fbTxnId}, kytTxnId=${kytTxnId})`);

  // best-effort 同步到持久化影子表，供重启后 rehydrate 时也能按 kytTxnId 精确命中
  // best-effort sync to the persistence shadow table, so a post-restart rehydrate can also match
  // precisely by kytTxnId
  // frozenAt 必须显式带上原始值——register() 的 UPSERT 对 frozen_at 不是 COALESCE 语义（无条件覆盖
  // 为传入值/当前时间），不传就会把这条记录的冻结时间错误地推迟成"现在"
  // frozenAt must be passed explicitly — register()'s UPSERT does NOT COALESCE frozen_at
  // (unconditionally overwrites with whatever's passed / defaults to now), omitting it would
  // incorrectly bump this record's freeze timestamp to "now"
  inboundFreezePersist.register({
    fbTxnId: entry.fbTxnId, kytTxnId, applicantId, direction: 'in',
    workspaceId: entry.workspaceId || null, frozenAt: entry.frozenAt,
  });
}

module.exports = {
  handleTrStatusChange,
  handleApplicantKytTxnCreatedWebhook,
  recordTravelRuleOutcome,
};
