'use strict';
/**
 * 「待定关联表」通用查找工具。
 * Generic lookup utility for "pending" association tables.
 *
 * tr-hash-sync-service.js、counterparty-profile-capture-service.js、freeze-coordinator-service.js
 * 都需要在收到 applicantKytTxnCreated Webhook 时，按 applicantId 找到本系统登记过、但 kytTxnId
 * 尚未补全的那条待定条目——这段查找逻辑基本一致，抽出来避免重复。
 * tr-hash-sync-service.js, counterparty-profile-capture-service.js and
 * freeze-coordinator-service.js all need, upon receiving an applicantKytTxnCreated webhook, to find
 * by applicantId a pending entry registered by this system whose kytTxnId is not yet filled in —
 * this lookup logic is largely identical across the three, so it's extracted here to avoid
 * duplication.
 *
 * 消歧问题 / The disambiguation problem:
 * 同一个 Sumsub applicantId 完全可能同时有 2 笔以上待定记录——最典型的场景是同一个用户短时间内
 * 收到两笔入金，都触发了 WebSDK 降级流程；也可能是同一用户同时发起两笔出金且都命中分支2。
 * 单纯按 applicantId 找第一条匹配的做法（本文件修复前的实现）在这种情况下会拿到错误的那一条——
 * webhook 携带的 kytTxnId 明明是"这一笔"专属的，却被无差别地绑定给"随便哪一笔尚待处理"的记录，
 * 后续无论是链上哈希回传、受益人档案捕获，还是（最严重的）Fireblocks 解冻，都会作用到错误的交易上。
 * The same Sumsub applicantId can genuinely have 2+ pending entries at once — most commonly, the
 * same user receives two deposits in a short window and both trigger the WebSDK fallback flow; or
 * the same user kicks off two outbound transfers that both land in Branch 2. Naively matching the
 * first entry for that applicantId (the pre-fix implementation) picks the wrong one in that case —
 * the webhook's kytTxnId genuinely belongs to "this one" transaction, but gets indiscriminately
 * bound to "whichever one happens to still be pending," and everything downstream — on-chain hash
 * sync-back, counterparty profile capture, and (most severely) Fireblocks unfreezing — ends up
 * acting on the wrong transaction.
 *
 * 解法 / Resolution:
 * Sumsub 允许在提交交易时附带我方自己的外部 txnId（顶层 txnId 字段，会被记在生成的 KYT 记录的
 * data.txnId 上，参见 travel-rule.service.js 的 submitTravelRuleAutomated() / initWebSDKToken() /
 * createInboundTravelRule() / initInboundWebSDK()）。当同一 applicantId 下确实存在多条待定记录时，
 * 用这笔 webhook 的 kytTxnId 反查一次交易详情，读回其 data.txnId，与各候选条目的 fbTxnId 精确比对，
 * 唯一命中才采用；查不到或对不上，宁可放弃自动处理、留给人工核对，也不去猜。
 * Sumsub lets a caller attach its own external txnId when submitting a transaction (the top-level
 * txnId field, recorded on the created KYT record's data.txnId — see submitTravelRuleAutomated() /
 * initWebSDKToken() / createInboundTravelRule() / initInboundWebSDK() in travel-rule.service.js).
 * When multiple pending entries genuinely exist under the same applicantId, this webhook's kytTxnId
 * is used to fetch the transaction detail once, read back its data.txnId, and compare it exactly
 * against each candidate's fbTxnId — only a unique match is accepted; if nothing is found or nothing
 * matches, this gives up on automatic resolution and leaves it for manual review rather than guessing.
 */

/**
 * 从 KYT 交易详情中读取我方提交时附带的外部 txnId(fbTxnId)。两个可能路径均已在本项目其它地方
 * 被观察到过(unhosted-wallet-service.js 读 record.data.txnId 这种嵌套形态；
 * counterparty-profile-capture-service.js 走 GET .../txns/{id}(不带 /one)读到的是不嵌套的扁平
 * 形态)，具体取决于调用的是哪个端点/是否带 /one 后缀，这里两种都尝试，避免因为响应形态假设错误
 * 而让消歧一直失效。
 * Reads back the external txnId (our fbTxnId) attached at submission time from a KYT transaction
 * detail. Both possible field paths have been observed elsewhere in this project (
 * unhosted-wallet-service.js reads the nested record.data.txnId shape;
 * counterparty-profile-capture-service.js's GET .../txns/{id} call, without the /one suffix, gets
 * back a flat, non-nested shape) depending on which endpoint/suffix is used, so both are tried here
 * to avoid disambiguation silently failing due to a wrong assumption about the response shape.
 */
function extractEchoedTxnId(detail) {
  return detail?.data?.txnId || detail?.txnId || null;
}

/**
 * 从一组已经收集好的候选条目中，解析出这次 applicantKytTxnCreated webhook 应该绑定的那一条。
 * 0 条候选 → 返回 null(非本系统登记的交易，忽略)；
 * 有 echoedTxnIdHint（webhook payload 自带的 kytDataTxnId）时优先在候选列表里精确比对
 * fbTxnId——不管候选是 1 条还是多条都先走这条路径，命中直接采用，不需要再发一次请求去问同一个
 * 答案；hint 缺失、或者 hint 给了但候选列表里找不到对应的 fbTxnId（比如候选池数据有问题，
 * hint 本身没错但本地记录对不上），则不再无条件信任"只有 1 条候选就默认是它"，而是回退调用
 * getKytTransaction(kytTxnId, envName) 取回详情、用其中真正回显的外部 txnId 重新核实一遍——
 * 哪怕候选只有 1 条，也要经过这层核实才采用，避免 hint 异常时把 kytTxnId 错绑到唯一候选上。
 * 两条路径最终都匹配不上则打印错误日志、返回 null，不做任何自动绑定(宁可要求人工核对，也不去猜
 * 错一笔真实资金)。
 *
 * Resolves, from an already-gathered set of candidates, which one this applicantKytTxnCreated
 * webhook should bind to.
 *   0 candidates → returns null (not a transaction registered by this system, ignore)
 *   When echoedTxnIdHint (the webhook payload's own kytDataTxnId) is given, it's tried first
 *     against the candidate list — regardless of whether there are 1 or several candidates — and
 *     used directly on a match, with no extra request needed to ask for the same answer again. When
 *     the hint is missing, or given but doesn't match any candidate (e.g. the candidate pool itself
 *     is off even though the hint is correct), this no longer unconditionally trusts "only 1
 *     candidate means it must be that one" — it falls back to calling
 *     getKytTransaction(kytTxnId, envName) and re-verifying against the detail's actual echoed
 *     external txnId, even with just 1 candidate, so a bad hint can't get a kytTxnId wrongly bound
 *     to the sole candidate. If neither path matches, logs an error and returns null — no automatic
 *     binding is attempted (better to require manual reconciliation than misdirect a real
 *     transaction).
 *
 * @param {object[]} candidates - 每个元素须有 fbTxnId 字段 / each element must have an fbTxnId field
 * @param {string} kytTxnId
 * @param {(kytTxnId: string, envName: string) => Promise<object>} getKytTransaction
 * @param {string} envName
 * @param {string} [logLabel] - 日志前缀，便于区分调用方 / log prefix, to distinguish the caller
 * @param {string} [echoedTxnIdHint] - webhook payload 自带的 kytDataTxnId，命中时可省去一次详情查询
 *   / the webhook payload's own kytDataTxnId — when present and matching, saves a detail lookup
 */
async function disambiguateCandidates(candidates, kytTxnId, getKytTransaction, envName, logLabel = 'Pending Store', echoedTxnIdHint = null) {
  if (candidates.length === 0) return null;

  if (echoedTxnIdHint) {
    const hinted = candidates.find(c => c.fbTxnId === echoedTxnIdHint);
    if (hinted) {
      if (candidates.length > 1) {
        console.log(`[${logLabel}] 使用 webhook payload 自带的 kytDataTxnId 消歧，跳过详情查询 (kytTxnId=${kytTxnId})`);
      }
      return hinted;
    }
    console.warn(`[${logLabel}] webhook payload 的 kytDataTxnId=${echoedTxnIdHint} 未匹配到候选列表 fbTxnId=[${candidates.map(c => c.fbTxnId).join(', ')}]，回退查详情核实 (kytTxnId=${kytTxnId})`);
  } else if (candidates.length === 1) {
    return candidates[0]; // 没给 hint 时，唯一候选沿用原有的直接信任逻辑，无需额外查询
  }

  console.warn(`[${logLabel}] 有 ${candidates.length} 条候选 (fbTxnId=[${candidates.map(c => c.fbTxnId).join(', ')}])，查详情核实外部 txnId (kytTxnId=${kytTxnId})`);
  let detail;
  try {
    detail = await getKytTransaction(kytTxnId, envName);
  } catch (e) {
    console.error(`[${logLabel}] 消歧查询交易详情失败，放弃自动绑定，需人工核对 (kytTxnId=${kytTxnId}):`, e?.response?.data || e.message);
    return null;
  }
  const echoedTxnId = extractEchoedTxnId(detail);
  const match = echoedTxnId ? candidates.find(c => c.fbTxnId === echoedTxnId) : null;
  if (match) {
    console.log(`[${logLabel}] 消歧成功 (kytTxnId=${kytTxnId} → fbTxnId=${match.fbTxnId})`);
    return match;
  }

  console.error(`[${logLabel}] 消歧失败：交易详情未回显可匹配的外部 txnId (echoed=${echoedTxnId || 'N/A'})，放弃自动绑定，需人工核对 kytTxnId=${kytTxnId} 应归属于 fbTxnId=[${candidates.map(c => c.fbTxnId).join(', ')}] 中的哪一笔`);
  return null;
}

module.exports = { disambiguateCandidates, extractEchoedTxnId };
