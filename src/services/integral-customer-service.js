'use strict';
/**
 * Integral 客户映射表（占位）的持久化 + 匹配逻辑。
 * Integral customer mapping table (placeholder) persistence + matching logic.
 *
 * 匹配规则是占位实现，按用户要求先用简单规则跑通全流程，待 Integral 客户标识体系确定后再替换：
 *   入金：按 (fireblocks_workspace_id, fireblocks_vault_account_id) 精确匹配，其次退回按
 *         (fireblocks_workspace_id, fireblocks_address) 匹配。
 *   出金：按 memo 是否包含某条映射记录的 memo_pattern 子串匹配（大小写不敏感），命中第一条。
 *
 * The matching rules are a placeholder — per the user's explicit instruction, ship a simple rule to
 * get the whole flow working end-to-end now, and swap it once the real Integral customer identity
 * scheme is confirmed:
 *   Inbound: exact match on (fireblocks_workspace_id, fireblocks_vault_account_id), falling back to
 *            (fireblocks_workspace_id, fireblocks_address).
 *   Outbound: substring match (case-insensitive) of the memo against a mapping row's memo_pattern,
 *             first match wins.
 */
const dbClient = require('./db-client');

const COLUMNS = `id, label, integral_customer_id, fireblocks_workspace_id, fireblocks_vault_account_id,
  fireblocks_address, memo_pattern, currency_code, created_at, updated_at`;

async function create({ label, integralCustomerId, fireblocksWorkspaceId, fireblocksVaultAccountId, fireblocksAddress, memoPattern, currencyCode }) {
  const result = await dbClient.query(
    `INSERT INTO travel_rule_integral_customers
       (label, integral_customer_id, fireblocks_workspace_id, fireblocks_vault_account_id, fireblocks_address, memo_pattern, currency_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     RETURNING ${COLUMNS}`,
    [label, integralCustomerId, fireblocksWorkspaceId || null, fireblocksVaultAccountId || null, fireblocksAddress || null, memoPattern || null, currencyCode || null]
  );
  return result.rows[0];
}

async function list() {
  if (!dbClient.isConfigured()) return [];
  const result = await dbClient.query(`SELECT ${COLUMNS} FROM travel_rule_integral_customers ORDER BY created_at DESC`);
  return result.rows;
}

async function get(id) {
  const result = await dbClient.query(`SELECT ${COLUMNS} FROM travel_rule_integral_customers WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

async function update(id, { label, integralCustomerId, fireblocksWorkspaceId, fireblocksVaultAccountId, fireblocksAddress, memoPattern, currencyCode } = {}) {
  const fields = [];
  const params = [id];
  const push = (col, val) => { params.push(val); fields.push(`${col} = $${params.length}`); };

  if (label !== undefined)                     push('label', label);
  if (integralCustomerId !== undefined)         push('integral_customer_id', integralCustomerId);
  if (fireblocksWorkspaceId !== undefined)      push('fireblocks_workspace_id', fireblocksWorkspaceId);
  if (fireblocksVaultAccountId !== undefined)   push('fireblocks_vault_account_id', fireblocksVaultAccountId);
  if (fireblocksAddress !== undefined)          push('fireblocks_address', fireblocksAddress);
  if (memoPattern !== undefined)                push('memo_pattern', memoPattern);
  if (currencyCode !== undefined)               push('currency_code', currencyCode);
  if (!fields.length) return get(id);
  fields.push('updated_at = NOW()');

  const result = await dbClient.query(
    `UPDATE travel_rule_integral_customers SET ${fields.join(', ')} WHERE id = $1 RETURNING ${COLUMNS}`,
    params
  );
  return result.rows[0] || null;
}

async function remove(id) {
  await dbClient.query(`DELETE FROM travel_rule_integral_customers WHERE id = $1`, [id]);
}

/** 入金匹配：按 workspace+vault，退回 workspace+address。数据库不可用/未命中返回 null，从不抛出。 */
/** Inbound matching: by workspace+vault, falling back to workspace+address. Returns null when the database is unavailable/no match — never throws. */
async function findByVaultOrAddress(workspaceId, vaultAccountId, address) {
  if (!dbClient.isConfigured()) return null;
  try {
    if (vaultAccountId) {
      const byVault = await dbClient.query(
        `SELECT ${COLUMNS} FROM travel_rule_integral_customers
         WHERE fireblocks_workspace_id = $1 AND fireblocks_vault_account_id = $2 LIMIT 1`,
        [workspaceId, vaultAccountId]
      );
      if (byVault.rows.length) return byVault.rows[0];
    }
    if (address) {
      const byAddress = await dbClient.query(
        `SELECT ${COLUMNS} FROM travel_rule_integral_customers
         WHERE fireblocks_workspace_id = $1 AND fireblocks_address = $2 LIMIT 1`,
        [workspaceId, address]
      );
      if (byAddress.rows.length) return byAddress.rows[0];
    }
    return null;
  } catch (e) {
    console.warn(`[Integral Customer] findByVaultOrAddress 查询失败 (workspaceId=${workspaceId}):`, e.message);
    return null;
  }
}

/** 出金匹配：memo 子串匹配（占位实现，见文件头说明）。数据库不可用/未命中返回 null。 */
/** Outbound matching: memo substring match (placeholder, see file header). Returns null when unavailable/no match. */
async function findByMemo(memo) {
  if (!dbClient.isConfigured() || !memo) return null;
  try {
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_integral_customers
       WHERE memo_pattern IS NOT NULL AND memo_pattern != '' AND $1 ILIKE '%' || memo_pattern || '%'
       ORDER BY LENGTH(memo_pattern) DESC LIMIT 1`,
      [memo]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Integral Customer] findByMemo 查询失败 (memo=${memo}):`, e.message);
    return null;
  }
}

module.exports = { create, list, get, update, remove, findByVaultOrAddress, findByMemo };
