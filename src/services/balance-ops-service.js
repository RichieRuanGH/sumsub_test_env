'use strict';
/**
 * Fireblocks ↔ Integral 客户余额上下分 · 核心业务编排。
 * Fireblocks <-> Integral client balance top-up/withdraw · core business orchestration.
 *
 * 入金（上分）：Fireblocks 入金交易到达时落一条不可篡改的审核记录（recordInboundDeposit，由
 * fireblocks-routes.js 的 recordEvent() best-effort 调用，与既有 Travel Rule 合规冻结流程完全独立
 * 并行）；人工在前端 Approve（调用 Integral 上账）/ Reject（必填原因，不上账）。
 *
 * 出金（下分）：initiateWithdraw 解析 memo → Integral 客户 + 预览可用余额（不产生任何副作用）；
 * confirmWithdraw 才真正建冻结台账 + 调用 Fireblocks 创建交易（要求前端有一次明确的二次确认）；
 * Fireblocks 交易链上确认完成 webhook 触发 handleWithdrawCompleted 解除冻结 + 调用 Integral 扣减。
 *
 * Inbound (top-up): when a Fireblocks inbound transaction arrives, an immutable review record is
 * written (recordInboundDeposit, called best-effort from fireblocks-routes.js's recordEvent(),
 * fully independent of and running in parallel with the existing Travel Rule compliance freeze flow);
 * staff Approve (calls Integral to credit) / Reject (reason required, no credit) from the frontend.
 *
 * Outbound (withdraw): initiateWithdraw resolves the memo -> an Integral customer + previews the
 * available balance (no side effects); only confirmWithdraw actually creates the hold ledger entry +
 * calls Fireblocks to create the transaction (requires an explicit second confirmation from the
 * frontend); the Fireblocks on-chain-completed webhook triggers handleWithdrawCompleted, which
 * releases the hold + calls Integral to debit.
 */
const dbClient = require('./db-client');
const fbClient = require('./fireblocks-client');
const integralClient = require('./integral-client');
const integralCustomerService = require('./integral-customer-service');
const persist = require('./integral-balance-persistence-service');

// ── 入金：审核队列 ────────────────────────────────────────
// ── Inbound: review queue ────────────────────────────────────────

/** 由 fireblocks-routes.js 的 recordEvent() best-effort 调用，从不抛出。 */
/** Called best-effort from fireblocks-routes.js's recordEvent(); never throws. */
async function recordInboundDeposit(result) {
  try {
    const ti = result?.txnInfo;
    if (!ti || ti.direction !== 'in') return;
    if (!dbClient.isConfigured()) return; // 无持久化台账，跳过（无法生成可审核记录）/ no persistence ledger, skip (can't produce a reviewable record)

    const customer = await integralCustomerService.findByVaultOrAddress(ti.workspaceId, ti.destinationVaultAccountId, ti.toWallet);
    await persist.createDepositRecord({
      fbTxnId: ti.txnId,
      workspaceId: ti.workspaceId,
      vaultAccountId: ti.destinationVaultAccountId,
      assetAddress: ti.toWallet,
      amount: ti.amount,
      currencyCode: ti.currencyCode,
      cryptoChain: ti.cryptoChain,
      memo: ti.memo,
      customerRefId: ti.userId,
      integralCustomerId: customer?.id || null,
    });
    console.log(`[Balance Ops] 入金审核记录已登记 (fbTxnId=${ti.txnId}, matchedCustomer=${customer?.id || '无'})`);
  } catch (e) {
    console.warn('[Balance Ops] recordInboundDeposit 失败:', e.message);
  }
}

async function listDeposits({ status } = {}) {
  return persist.listDepositRecords({ status });
}

async function approveDeposit(id, { decidedBy } = {}) {
  const record = await persist.getDepositRecord(id);
  if (!record) throw new Error('审核记录不存在');
  if (record.status !== 'pending_review') throw new Error(`该记录已处理过 (status=${record.status})`);

  let creditResult = null;
  if (record.integral_customer_id) {
    const mapping = await integralCustomerService.get(record.integral_customer_id);
    creditResult = await integralClient.creditBalance({
      integralCustomerId: mapping?.integral_customer_id || null,
      amount: record.amount,
      currencyCode: record.currency_code,
      reference: record.fb_txn_id,
    });
  } else {
    console.warn(`[Balance Ops] 审核通过但未解析到 Integral 客户映射 (depositId=${id})，跳过真实上账调用`);
    creditResult = { stub: true, reason: 'no_customer_mapping' };
  }

  const updated = await persist.decideDepositRecord(id, { status: 'approved', decidedBy, integralCreditResult: creditResult });
  if (!updated) throw new Error('状态更新失败，该记录可能已被他人处理');
  return updated;
}

async function rejectDeposit(id, { reason, decidedBy } = {}) {
  if (!reason || !reason.trim()) throw new Error('拒绝原因必填');
  const record = await persist.getDepositRecord(id);
  if (!record) throw new Error('审核记录不存在');
  if (record.status !== 'pending_review') throw new Error(`该记录已处理过 (status=${record.status})`);

  const updated = await persist.decideDepositRecord(id, { status: 'rejected', decidedBy, rejectReason: reason.trim() });
  if (!updated) throw new Error('状态更新失败，该记录可能已被他人处理');
  return updated;
}

// ── 出金：解析预览 → 确认发起 → 链上完成回调 ──────────────
// ── Outbound: resolve/preview -> confirm & submit -> on-chain-completed callback ──────────────

/** 计算某 Integral 客户当前可用余额（Integral 查询余额 − 本地未释放冻结之和）。 */
/** Computes an Integral customer's current available balance (Integral-queried balance minus the sum of local open holds). */
async function getAvailableBalance(customerRow) {
  const bal = await integralClient.getAccountBalances(customerRow.integral_customer_id, customerRow.currency_code);
  const held = await persist.getOpenHoldsSum(customerRow.id, customerRow.currency_code);
  return { available: bal.balance - held, queriedBalance: bal.balance, held, stub: bal.stub };
}

/** 第一步：不产生任何副作用，仅解析 memo → Integral 客户 + 生成待确认的出金请求行。 */
/** Step 1: no side effects — only resolves memo -> Integral customer and creates a pending-confirm withdraw request row. */
async function initiateWithdraw({ workspaceId, vaultAccountId, assetId, destinationAddress, amount, memo, requestedBy }) {
  if (!dbClient.isConfigured()) {
    throw new Error('数据库未配置：出金功能需要持久化台账才能安全记录冻结/发送状态，已阻止操作');
  }
  if (!vaultAccountId || !assetId || !destinationAddress) throw new Error('vaultAccountId / assetId / destinationAddress 均为必填');
  const amt = parseFloat(amount);
  if (!(amt > 0)) throw new Error('金额必须大于 0');

  const customer = await integralCustomerService.findByMemo(memo);
  const request = await persist.createWithdrawRequest({
    workspaceId, vaultAccountId, assetId, destinationAddress, amount: amt, memo,
    integralCustomerId: customer?.id || null, requestedBy,
  });

  let balanceInfo = null;
  if (customer) balanceInfo = await getAvailableBalance(customer);

  return { request, matchedCustomer: customer || null, balanceInfo };
}

/** 第二步：前端二次确认后调用——建冻结台账 + 真正调用 Fireblocks 创建交易。 */
/** Step 2: called after the frontend's second confirmation — creates the hold ledger entry + actually calls Fireblocks to create the transaction. */
async function confirmWithdraw(id, { confirmedBy } = {}) {
  const request = await persist.getWithdrawRequest(id);
  if (!request) throw new Error('出金请求不存在');
  if (request.status !== 'pending_confirm') throw new Error(`该请求状态为 ${request.status}，不可确认`);

  let holdId = null;
  if (request.integral_customer_id) {
    const customer = await integralCustomerService.get(request.integral_customer_id);
    if (customer) {
      const { available } = await getAvailableBalance(customer);
      if (available < parseFloat(request.amount)) {
        throw new Error(`可用余额不足 (可用 ${available}, 请求 ${request.amount})`);
      }
      const hold = await persist.createHold({
        integralCustomerId: customer.id, amount: request.amount, currencyCode: customer.currency_code, withdrawRequestId: request.id,
      });
      holdId = hold.id;
    }
  } else {
    console.warn(`[Balance Ops] 出金请求未解析到 Integral 客户 (id=${id})，跳过余额冻结，仅发送 Fireblocks 交易`);
  }

  await persist.updateWithdrawRequest(id, { status: 'holding', holdId });

  try {
    const tx = await fbClient.createTransaction({
      workspaceId: request.workspace_id,
      assetId: request.asset_id,
      sourceVaultAccountId: request.vault_account_id,
      destinationAddress: request.destination_address,
      amount: request.amount,
      note: request.memo,
    });
    console.log(`[Balance Ops] 出金交易已提交 (withdrawRequestId=${id}, fbTxnId=${tx?.id}, confirmedBy=${confirmedBy || '-'})`);
    return persist.updateWithdrawRequest(id, { status: 'submitted', fbTxnId: tx?.id || null });
  } catch (e) {
    console.error(`[Balance Ops] 出金 Fireblocks 交易创建失败 (withdrawRequestId=${id}):`, e?.response?.data || e.message);
    if (holdId) await persist.releaseHold(holdId);
    await persist.updateWithdrawRequest(id, { status: 'failed', errorMessage: JSON.stringify(e?.response?.data || e.message) });
    throw e;
  }
}

async function cancelWithdraw(id) {
  const request = await persist.getWithdrawRequest(id);
  if (!request) throw new Error('出金请求不存在');
  if (!['pending_confirm', 'holding'].includes(request.status)) throw new Error(`该请求状态为 ${request.status}，不可取消`);
  if (request.hold_id) await persist.releaseHold(request.hold_id);
  return persist.updateWithdrawRequest(id, { status: 'cancelled' });
}

async function listWithdrawals({ status } = {}) {
  return persist.listWithdrawRequests({ status });
}

/**
 * Fireblocks 出金交易链上确认完成 webhook（isCompleted 分支）best-effort 调用，从不抛出。
 * 未命中出金台账（不是本流程发起的交易）或非 submitted 状态则静默跳过。
 * Called best-effort from the Fireblocks on-chain-completed webhook branch (isCompleted); never
 * throws. Silently skips when no match is found in the withdraw ledger (not a transaction this flow
 * initiated) or the status isn't submitted.
 */
async function handleWithdrawCompleted(fbTxnId, txHash) {
  try {
    const request = await persist.findWithdrawRequestByFbTxnId(fbTxnId);
    if (!request || request.status !== 'submitted') return;

    if (request.hold_id) await persist.releaseHold(request.hold_id);

    if (request.integral_customer_id) {
      const customer = await integralCustomerService.get(request.integral_customer_id);
      try {
        await integralClient.debitBalance({
          integralCustomerId: customer?.integral_customer_id || null,
          amount: request.amount,
          currencyCode: customer?.currency_code,
          reference: fbTxnId,
        });
      } catch (e) {
        console.error(`[Balance Ops] Integral 扣减调用失败 (withdrawRequestId=${request.id}):`, e?.response?.data || e.message);
      }
    }

    await persist.updateWithdrawRequest(request.id, { status: 'completed', completedAt: new Date().toISOString() });
    console.log(`[Balance Ops] 出金完成 (withdrawRequestId=${request.id}, fbTxnId=${fbTxnId}, txHash=${txHash})`);
  } catch (e) {
    console.warn('[Balance Ops] handleWithdrawCompleted 失败:', e.message);
  }
}

module.exports = {
  recordInboundDeposit, listDeposits, approveDeposit, rejectDeposit,
  initiateWithdraw, confirmWithdraw, cancelWithdraw, listWithdrawals, handleWithdrawCompleted,
};
