'use strict';
/**
 * 出金受益人档案服务(Postgres 存储)。记录"发送方 applicant → 受益人钱包"这一对关系
 * 已收集到的身份信息(身份、支付方式、对方 VASP internalId),是出金 Travel Rule
 * 全自动提交(跳过 SDK)的核心依据。
 *
 * Outbound counterparty (beneficiary) profile service (Postgres-backed). Records the identity
 * info collected for a "sender applicant → counterparty wallet" pair — the basis for fully
 * automated outbound Travel Rule submission (skipping the SDK).
 *
 * 需要的表结构(建表 DDL 请参考宿主项目的迁移脚本):
 * Requires this table shape (see the host project's migration scripts for the DDL):
 *   travel_rule_counterparty_profiles(
 *     applicant_id, sender_wallet_address, counterparty_wallet_address, counterparty_type,
 *     counterparty_info JSONB, counterparty_vasp_internal_id, currency_code, crypto_chain, env,
 *     UNIQUE(applicant_id, counterparty_wallet_address, env)
 *   )
 *
 * 数据库未配置或查询失败时一律静默降级(返回 null / 跳过写入),绝不抛出异常影响主流程。
 * Degrades silently (returns null / skips writing) when the database is unavailable — never
 * throws in a way that would break the caller's main flow.
 */
class CounterpartyProfileService {
  /** @param {{database:object}} config - database 为 DatabaseService 实例(或兼容 {isConfigured,query} 的对象) */
  constructor(config = {}) {
    this.db = config.database;
  }

  /** 查找是否已有该 (applicant, 受益人钱包) 的已知档案 */
  async findProfile({ applicantId, counterpartyWallet, env }) {
    if (!this.db?.isConfigured()) return null;
    try {
      const result = await this.db.query(
        `SELECT * FROM travel_rule_counterparty_profiles
         WHERE applicant_id = $1 AND counterparty_wallet_address = $2 AND env = $3
         LIMIT 1`,
        [applicantId, counterpartyWallet, env]
      );
      return result.rows[0] || null;
    } catch (e) {
      console.warn('[CounterpartyProfileModule] 查询失败:', e.message);
      return null;
    }
  }

  /** 写入/更新受益人档案(upsert)。数据库不可用或写入失败时静默跳过,不抛出异常。 */
  async saveProfile({
    applicantId, senderWallet, counterpartyWallet,
    counterpartyType, counterpartyInfo, counterpartyVaspInternalId,
    currencyCode, cryptoChain, env,
  }) {
    if (!this.db?.isConfigured()) {
      console.warn('[CounterpartyProfileModule] 数据库未配置,跳过保存');
      return;
    }
    try {
      await this.db.query(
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
      console.log(`[CounterpartyProfileModule] 已保存 (applicantId=${applicantId}, counterpartyWallet=${counterpartyWallet})`);
    } catch (e) {
      console.warn('[CounterpartyProfileModule] 保存失败:', e.message);
    }
  }
}

module.exports = { CounterpartyProfileService };
