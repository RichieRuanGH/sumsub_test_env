'use strict';
/**
 * Fireblocks 交易信息提取 + 核心业务编排（出金分支1/2、入金 After Deposit + 冻结 + 通知）。
 *
 * 纯业务逻辑，不依赖 Express/req/res —— 可被 Webhook 路由、模拟测试路由，
 * 或未来任何其他触发源（CLI、消息队列消费者等）直接调用。
 */
const config          = require('../config');
const fbClient        = require('./fireblocks-client');
const applicantService = require('./applicant-service');
const trService        = require('./travel-rule-service');
const notify            = require('./notification-service');
const freezeStore      = require('./freeze-store');

// ════════════════════════════════════════════════════════
// 从 Fireblocks webhook data 对象提取标准化交易信息
//
// resourceId 优先作为 txnId（新 Fireblocks webhook 格式顶层字段）
// 钱包地址解析优先级：
//   1. data.sourceAddress / data.destinationAddress
//   2. 若空且 Fireblocks API 已配置 → 调用 GET /v1/vault/accounts/{id}/{assetId}/addresses
// ════════════════════════════════════════════════════════
async function extractTxnInfo(data, resourceId = null) {
  const txnId    = resourceId || data.id;
  const srcType  = data.source?.type || '';
  const dstType  = data.destination?.type || '';
  const isVaultSrc  = ['VAULT_ACCOUNT', 'INTERNAL_WALLET'].includes(srcType);
  const isVaultDest = ['VAULT_ACCOUNT', 'INTERNAL_WALLET'].includes(dstType);
  // 外部 → 我方 vault = 入金；我方 vault → 外部 = 出金
  const direction   = (!isVaultSrc && isVaultDest) ? 'in' : 'out';

  // ── 钱包地址解析 ─────────────────────────────────────
  let fromWallet = (data.sourceAddress      || '').trim();
  let toWallet   = (data.destinationAddress || '').trim();

  if (fbClient.isConfigured()) {
    // 发送方地址为空时，查询 Fireblocks vault 地址
    if (!fromWallet && data.source?.id && data.assetId) {
      try {
        fromWallet = await fbClient.getVaultAddress(data.source.id, data.assetId) || '';
        if (fromWallet) console.log(`[FB] 发送方钱包查询成功: vault=${data.source.id} → ${fromWallet}`);
      } catch (e) {
        console.warn(`[FB] 发送方钱包查询失败 (vault=${data.source.id} asset=${data.assetId}):`, e.message);
      }
    }

    // 接收方地址为空时，查询 Fireblocks vault 地址
    if (!toWallet && data.destination?.id && data.assetId) {
      try {
        toWallet = await fbClient.getVaultAddress(data.destination.id, data.assetId) || '';
        if (toWallet) console.log(`[FB] 接收方钱包查询成功: vault=${data.destination.id} → ${toWallet}`);
      } catch (e) {
        console.warn(`[FB] 接收方钱包查询失败 (vault=${data.destination.id} asset=${data.assetId}):`, e.message);
      }
    }
  } else if (!fromWallet || !toWallet) {
    console.warn('[FB] FIREBLOCKS_API_KEY 未配置，无法查询 vault 钱包地址');
  }

  // 最终回退：使用 walletId（部分事件类型会提供）
  if (!fromWallet) fromWallet = data.source?.walletId || null;
  if (!toWallet)   toWallet   = data.destination?.walletId || null;

  // customerRefId 若含 @ 则视为邮箱，否则使用默认通知邮箱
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
  };
}

// ════════════════════════════════════════════════════════
// 核心业务：处理 TRANSACTION_CREATED / transaction.created
// 返回值含 txnInfo，供调用方存入事件日志
// ════════════════════════════════════════════════════════
async function handleTransactionCreated(data, envName, resourceId = null) {
  const operation = data.operation || data.type || '';
  if (operation && operation !== 'TRANSFER') {
    console.log(`[FB] 非 TRANSFER 操作 (${operation})，跳过`);
    return { action: 'skipped', reason: 'non_transfer', txnInfo: null };
  }

  const txnInfo = await extractTxnInfo(data, resourceId);
  console.log(`[FB] TRANSACTION | txnId=${txnInfo.txnId} | dir=${txnInfo.direction} | amount=${txnInfo.amount} | from=${txnInfo.fromWallet || '?'} | to=${txnInfo.toWallet || '?'} | env=${envName || 'default'}`);

  // 金额精确为 0.014 时触发入金 TR + 冻结测试流程（无论原方向）
  if (Math.abs(txnInfo.amount - 0.014) < 1e-9 && txnInfo.direction !== 'in') {
    console.log('[FB] 检测到测试金额 0.014，强制触发入金 TR + 冻结流程（钱包地址对调）');
    const tmp        = txnInfo.fromWallet;
    txnInfo.fromWallet = txnInfo.toWallet;
    txnInfo.toWallet   = tmp;
    txnInfo.direction  = 'in';
  }

  // ── 入金：After Deposit TR + 冻结 + 通知邮件 ─────────
  if (txnInfo.direction === 'in') {
    let trTxnId          = null;
    let trStatus         = null;
    let sdkToken         = null;
    let sumsubApplicantId = null;

    // 步骤1：查重，避免对同一笔入金重复创建 TR 交换
    // paymentTxnId 不可用时，findInboundTxn 会退化为按发送方钱包+接收方钱包+金额(±1)查询
    const existingIn = await trService.findInboundTxn(txnInfo.txnId, txnInfo.toWallet, envName, {
      counterpartyWallet: txnInfo.fromWallet,
      amount: txnInfo.amount,
    });
    if (existingIn.found) {
      console.log(`[FB] 入金：已有 TR case (id=${existingIn.txnId})，跳过创建`);
      trTxnId  = existingIn.txnId;
      trStatus = 'existing';
    } else if (txnInfo.fromWallet && txnInfo.toWallet) {
      // 步骤2a：优先尝试直接 API（POST /resources/kyt/txns），需 Dashboard 启用规则包
      try {
        const trResult    = await trService.createInboundTravelRule(txnInfo, envName);
        trTxnId           = trResult.id || trResult.txnId || null;
        trStatus          = trResult.status || 'created';
        sumsubApplicantId = trResult.applicantId || null;
        console.log(`[FB] 入金：TR 已提交 (id=${trTxnId}, status=${trStatus})`);
      } catch (e) {
        if (e?.response?.status === 404) {
          // 步骤2b：降级为 WebSDK 方式（不需要 Dashboard 规则包）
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

    // 步骤3：冻结 Fireblocks 入金交易（等待 TR 完成后解冻）
    // 仅当 TR 成功创建（非已有/非跳过/非失败）时才冻结
    let frozen   = false;
    let frozenAt = null;
    const needsFreeze = trStatus === 'created' || trStatus === 'sdk_created';
    if (needsFreeze && fbClient.isConfigured()) {
      try {
        await fbClient.freezeTransaction(txnInfo.txnId);
        frozen   = true;
        frozenAt = new Date().toISOString();
        // 存储映射：Sumsub TR ID / applicantId → Fireblocks txnId，供 TR 完成时解冻
        const entry = { fbTxnId: txnInfo.txnId, direction: 'in', frozenAt, frozen: true };
        if (trTxnId)           freezeStore.set(trTxnId,              entry);
        if (sumsubApplicantId) freezeStore.set(`app:${sumsubApplicantId}`, entry);
        console.log(`[FB] 入金：交易已冻结 fbTxnId=${txnInfo.txnId}`);
      } catch (e) {
        console.warn('[FB] 入金：冻结失败（交易可能已结算或不支持冻结）:', e?.response?.data || e.message);
      }
    }

    // 步骤4：发送邮件（有 SDK token 则附链接，否则发纯通知）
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
  if (!txnInfo.fromWallet || !txnInfo.toWallet) {
    console.warn('[FB] 出金缺少钱包地址，跳过 TR 流程');
    return { action: 'skipped', reason: 'missing_wallets', txnInfo };
  }

  // ── 分支1：已有 TR case ──────────────────────────────
  const existing = await trService.findExistingCase(txnInfo.fromWallet, envName);
  if (existing.found) {
    console.log(`[FB] 分支1：已有 case (txnId=${existing.txnId})，直接提交 TR`);
    const applicant = await applicantService.getApplicant(existing.applicantId, envName);
    const result    = await trService.submitTravelRuleDirect(existing.applicantId, txnInfo, envName);
    console.log(`[FB] 分支1 完成：applicantId=${applicant.id}`);
    return { action: 'direct_submit', applicantId: applicant.id, existingTxnId: existing.txnId, result, emailSent: false, txnInfo };
  }

  // ── 分支2：无已有 case ───────────────────────────────
  console.log(`[FB] 分支2：无已有 case，创建 applicant 并生成 WebSDK`);
  const { applicant } = await applicantService.getOrCreateApplicant(txnInfo.userId, { env: envName });
  const tokenData     = await trService.initWebSDKToken(txnInfo.userId, txnInfo, envName);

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
