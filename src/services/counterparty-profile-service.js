'use strict';
/**
 * 出金受益人档案服务。
 * Outbound counterparty (beneficiary) profile service.
 *
 * 记录"发送方 applicant → 受益人钱包"这一对关系已收集到的身份信息
 * Records the identity information collected for a given "sender applicant → counterparty wallet" pair
 * （身份、支付方式、对方 VASP internalId），是出金 Travel Rule 全自动
 * (identity, payment method, counterparty VASP internalId) — the core basis for fully automated
 * 提交（跳过 SDK）的核心依据。
 * outbound Travel Rule submission (skipping the SDK).
 *
 * 数据库未配置或查询失败时一律静默降级（返回 null / 跳过写入），
 * If the database is not configured or a query fails, always degrade silently (return null / skip writing),
 * 绝不影响出金主流程——找不到档案时上层会自动回退到 WebSDK 收集路径。
 * never affecting the main outbound flow — if no profile is found, the caller automatically falls back to the WebSDK collection path.
 */
const dbClient = require('./db-client');

/**
 * 查找是否已有该 (applicant, 受益人钱包) 的已知档案。
 * Look up whether a known profile already exists for this (applicant, counterparty wallet) pair.
 * 返回 null 表示未找到，或数据库不可用（调用方应据此回退到 WebSDK 流程）。
 * Returns null if not found, or if the database is unavailable (caller should fall back to the WebSDK flow accordingly).
 */
async function findProfile({ applicantId, counterpartyWallet, env }) {
  if (!dbClient.isConfigured()) return null;
  try {
    const result = await dbClient.query(
      `SELECT * FROM travel_rule_counterparty_profiles
       WHERE applicant_id = $1 AND counterparty_wallet_address = $2 AND env = $3
       LIMIT 1`,
      [applicantId, counterpartyWallet, env]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn('[Counterparty Profile] 查询失败:', e.message);
    return null;
  }
}

/**
 * 写入/更新受益人档案（upsert）。
 * Write/update the counterparty (beneficiary) profile (upsert).
 * 数据库不可用或写入失败时静默跳过，不抛出异常。
 * Silently skips without throwing if the database is unavailable or the write fails.
 */
async function saveProfile({
  applicantId, senderWallet, counterpartyWallet,
  counterpartyType, counterpartyInfo, counterpartyVaspInternalId,
  currencyCode, cryptoChain, env,
}) {
  if (!dbClient.isConfigured()) {
    console.warn('[Counterparty Profile] 数据库未配置，跳过保存');
    return;
  }
  try {
    await dbClient.query(
      `INSERT INTO travel_rule_counterparty_profiles
         (applicant_id, sender_wallet_address, counterparty_wallet_address, counterparty_type,
          counterparty_info, counterparty_vasp_internal_id, currency_code, crypto_chain, env)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (applicant_id, counterparty_wallet_address, env) DO UPDATE SET
         sender_wallet_address         = EXCLUDED.sender_wallet_address,
         counterparty_type             = EXCLUDED.counterparty_type,
         counterparty_info             = EXCLUDED.counterparty_info,
         counterparty_vasp_internal_id = EXCLUDED.counterparty_vasp_internal_id,
         currency_code                 = EXCLUDED.currency_code,
         crypto_chain                  = EXCLUDED.crypto_chain`,
      [
        applicantId, senderWallet, counterpartyWallet, counterpartyType,
        JSON.stringify(counterpartyInfo || {}), counterpartyVaspInternalId || null,
        currencyCode || null, cryptoChain || null, env,
      ]
    );
    console.log(`[Counterparty Profile] 已保存 (applicantId=${applicantId}, counterpartyWallet=${counterpartyWallet})`);
  } catch (e) {
    console.warn('[Counterparty Profile] 保存失败:', e.message);
  }
}

module.exports = { findProfile, saveProfile };
