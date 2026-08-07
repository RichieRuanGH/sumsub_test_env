'use strict';
/**
 * 入金 Travel Rule 预检业务编排（对手方 VASP 主动发起的 Incoming Transfer Request）。
 * 对应官方文档 "Check Travel Rule Transactions Sent by Counterparty VASPs" 的 Step 2-4：
 *   Step2 GET 详情 + 读 needMasking
 *   Step3 钱包归属权确认/拒绝
 *   Step4（数据交叉核对由 Sumsub 自动完成，approved/rejected 结果通过 Step5 之后的 webhook 得知）
 *
 * 与现有"After Deposit 自主提交"入金流程共存的关键：applicantKytTxnCreated 到达时，
 * 先判断这个 kytTxnId 是否为我方自主创建的记录——判断依据是 freeze-store.js（入金自主提交
 * 冻结时会以 trTxnId 和 app:{applicantId} 两个 key 登记同一条 entry，见
 * fireblocks-transaction-service.js:186-188）。命中任一 key 说明是自主提交产生的事件，交给
 * 现有流程处理，本模块不介入；未命中才视为对手方发起的预检，登记新记录并跑归属权确认。
 *
 * Inbound Travel Rule precheck orchestration (counterparty-VASP-initiated Incoming Transfer
 * Request). Corresponds to Steps 2-4 of the official "Check Travel Rule Transactions Sent by
 * Counterparty VASPs" doc.
 *
 * Key to coexisting with the existing "After Deposit" self-initiated inbound flow: when
 * applicantKytTxnCreated arrives, first check whether this kytTxnId is a record we created
 * ourselves — determined via freeze-store.js (self-initiated inbound freezes register the same
 * entry under both the trTxnId key and the app:{applicantId} key, see
 * fireblocks-transaction-service.js:186-188). A hit on either key means this event belongs to the
 * self-initiated flow and is left untouched; only a miss is treated as a counterparty-initiated
 * precheck, which gets a new record and runs wallet-ownership confirmation.
 */
const trService        = require('./travel-rule-service');
const freezeStore       = require('./freeze-store');
const vaultAddressService = require('./fireblocks-vault-address-service');
const incomingReqPersist  = require('./incoming-request-persistence-service');

/** 判断某个 kytTxnId/applicantId 是否对应我方自主创建的入金 TR 记录（见文件头注释） */
/** Determines whether a kytTxnId/applicantId corresponds to a self-initiated inbound TR record (see file header) */
function isSelfInitiated(kytTxnId, applicantId) {
  if (kytTxnId && freezeStore.get(kytTxnId)) return true;
  if (applicantId && freezeStore.get(`app:${applicantId}`)) return true;
  return false;
}

/**
 * 从 GET /resources/kyt/txns/{id}/one 的响应中提取双方钱包地址。
 * Extracts both parties' wallet addresses from the GET .../one response.
 *
 * 字段路径修正：本函数此前只读了不带 data. 前缀的扁平路径（按 findInboundTxn 查询参数推断，
 * 未经真实响应验证）。unhosted-wallet-service.js 的 handleOnHold() 同样调用
 * trService.getKytTransaction()（即这个 /one 端点），但读的是 record.data.applicant.../
 * record.data.counterparty...（嵌套在 data 下）——两处对同一端点的响应形状假设互相矛盾，其中一处
 * 必然一直返回 undefined。以 unhosted-wallet-service.js 的嵌套形状为准（同一个 /one 端点，没有
 * 理由在这两处返回不同形状），两种路径都尝试，嵌套优先，避免因为响应形状判断错误导致这里一直解析
 * 不出钱包地址（此前会命中下面第 76-77 行的警告并跳过归属权自动确认，需人工复核每一笔）。
 * Field-path fix: this function previously only read the flat, non-data.-prefixed path (inferred by
 * analogy to findInboundTxn's query params, never verified against a real response).
 * unhosted-wallet-service.js's handleOnHold() also calls trService.getKytTransaction() (the same
 * /one endpoint) but reads record.data.applicant.../record.data.counterparty... (nested under data)
 * — two spots assuming contradictory response shapes for the same endpoint, one of them must have
 * always returned undefined. Deferring to unhosted-wallet-service.js's nested shape (no reason the
 * same /one endpoint would return a different shape in two call sites); both paths are tried here,
 * nested first, so a wrong shape assumption doesn't silently keep failing to resolve a wallet address
 * (previously this would hit the warning below and skip automatic ownership confirmation, forcing
 * manual review on every single request).
 */
function extractWallets(txn) {
  const destinationWallet = txn?.data?.applicant?.paymentMethod?.accountId || txn?.applicant?.paymentMethod?.accountId || txn?.applicantWalletAddress || null;
  const originWallet      = txn?.data?.counterparty?.paymentMethod?.accountId || txn?.counterparty?.paymentMethod?.accountId || txn?.counterpartyWalletAddress || null;
  return { destinationWallet, originWallet };
}

/**
 * Sumsub Webhook: applicantKytTxnCreated。
 * 自主提交场景直接返回（交给 tr-hash-sync-service.js / counterparty-profile-capture-service.js 处理，本函数不重复介入）；
 * 对手方发起场景：取详情 → 判断归属权 → 登记预检记录。
 */
async function handleApplicantKytTxnCreated(payload, envName) {
  const kytTxnId    = payload.kytTxnId;
  const applicantId = payload.applicantId || null;
  if (!kytTxnId) return;

  if (isSelfInitiated(kytTxnId, applicantId)) {
    return; // 自主提交产生的事件，不属于对手方预检场景 / event from our own self-initiated submission, not an incoming precheck
  }
  if (await incomingReqPersist.exists(kytTxnId)) {
    return; // 已登记过（例如 Sumsub 重发 webhook），避免重复处理 / already registered (e.g. Sumsub retried the webhook), avoid reprocessing
  }

  let txn;
  try {
    txn = await trService.getKytTransaction(kytTxnId, envName);
  } catch (e) {
    console.warn(`[Incoming Transfer] 获取交易详情失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
    return;
  }

  const needMasking = !!(txn?.data?.needMasking ?? txn?.needMasking);
  const { destinationWallet, originWallet } = extractWallets(txn);
  if (!destinationWallet) {
    console.warn(`[Incoming Transfer] 未能从交易详情解析出我方钱包地址 (kytTxnId=${kytTxnId})，请核对 GET .../one 响应字段`);
  }

  // Step 3：钱包归属权确认 —— 命中本地 Vault 地址缓存则自动确认，未命中则标记待人工复核（不自动确认也不自动拒绝）
  // Step 3: wallet ownership confirmation — auto-confirm on a cache hit; on a miss, mark pending
  // manual review (never auto-confirm or auto-deny)
  let ownershipStatus = 'pending_manual';
  let workspaceId = null;
  if (destinationWallet) {
    const owned = await vaultAddressService.isOurWallet(destinationWallet);
    if (owned) {
      workspaceId = owned.workspaceId;
      try {
        await trService.confirmWalletOwnership(kytTxnId, true, envName);
        ownershipStatus = 'confirmed';
      } catch (e) {
        console.warn(`[Incoming Transfer] 归属权确认调用失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
      }
    } else {
      console.warn(`[Incoming Transfer] 钱包地址未命中本方 Vault 缓存，待人工复核 (kytTxnId=${kytTxnId}, wallet=${destinationWallet})`);
    }
  }

  await incomingReqPersist.upsert({
    kytTxnId,
    workspaceId,
    needMasking,
    destinationWallet,
    originWallet,
    ownershipStatus,
    trStatus: 'created',
    applicantId,
    counterpartyInfo: txn?.data?.counterparty || txn?.counterparty || null,
    env: envName,
  });

  console.log(`[Incoming Transfer] 已登记对手方预检请求 (kytTxnId=${kytTxnId}, ownership=${ownershipStatus}, needMasking=${needMasking})`);
}

/** Sumsub Webhook: applicantKytOnHold —— 仅当此 kytTxnId 是对手方发起的预检记录时才更新（自主提交场景由 freeze-coordinator-service.js 处理冻结态） */
async function handleOnHold(payload) {
  const kytTxnId = payload.kytTxnId;
  if (!kytTxnId || !(await incomingReqPersist.exists(kytTxnId))) return;
  await incomingReqPersist.updateOutcome(kytTxnId, { trStatus: 'on_hold', onHoldAt: new Date().toISOString() });
  console.warn(`[Incoming Transfer] 预检请求转入人工审核 (kytTxnId=${kytTxnId})`);
}

/** Sumsub Webhook: applicantKytTxnDataChanged —— 重新拉取详情并更新快照，不触发状态跳转 */
async function handleDataChanged(payload, envName) {
  const kytTxnId = payload.kytTxnId;
  if (!kytTxnId || !(await incomingReqPersist.exists(kytTxnId))) return;
  try {
    const txn = await trService.getKytTransaction(kytTxnId, envName);
    const { destinationWallet, originWallet } = extractWallets(txn);
    await incomingReqPersist.upsert({
      kytTxnId,
      needMasking: !!(txn?.data?.needMasking ?? txn?.needMasking),
      destinationWallet,
      originWallet,
      ownershipStatus: undefined, // 不覆盖已有归属权状态 / don't overwrite the existing ownership status — handled below
      trStatus: undefined,
      counterpartyInfo: txn?.data?.counterparty || txn?.counterparty || null,
    });
    console.log(`[Incoming Transfer] 交易数据已变更，快照已更新 (kytTxnId=${kytTxnId})`);
  } catch (e) {
    console.warn(`[Incoming Transfer] 数据变更后重新获取详情失败 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
  }
}

/** Sumsub Webhook: applicantKytTxnApproved / applicantKytTxnRejected —— 更新预检记录的最终结果 */
async function handleApprovalOutcome(payload) {
  const kytTxnId = payload.kytTxnId;
  if (!kytTxnId || !(await incomingReqPersist.exists(kytTxnId))) return;
  const approved = payload.type === 'applicantKytTxnApproved';
  const now = new Date().toISOString();
  await incomingReqPersist.updateOutcome(kytTxnId, approved ? { trStatus: 'approved', approvedAt: now } : { trStatus: 'rejected', rejectedAt: now });
  console.log(`[Incoming Transfer] 预检请求最终结果: ${approved ? '✅ approved' : '❌ rejected'} (kytTxnId=${kytTxnId})`);
}

/** 前端人工复核：确认或拒绝钱包归属权 */
async function confirmOwnershipManually(kytTxnId, confirmed, envName, workspaceId) {
  await trService.confirmWalletOwnership(kytTxnId, confirmed, envName);
  await incomingReqPersist.updateOwnership(kytTxnId, confirmed ? 'confirmed' : 'unconfirmed', workspaceId);
}

module.exports = {
  isSelfInitiated,
  handleApplicantKytTxnCreated,
  handleOnHold,
  handleDataChanged,
  handleApprovalOutcome,
  confirmOwnershipManually,
};
