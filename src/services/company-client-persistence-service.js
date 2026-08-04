'use strict';
/**
 * 本公司客户登记表 + Vault 绑定表的持久化服务（出金 Travel Rule 自动化场景1）。
 * 覆盖 travel_rule_company_clients / travel_rule_company_client_vaults 两张表的读写，
 * 供 company-client-service.js（管理侧编排）和 company-outbound-service.js（webhook 侧匹配）调用。
 * 数据库不可用/未配置时一律静默跳过或返回空结果（console.warn），约定与
 * applicant-persistence-service.js、incoming-request-persistence-service.js 一致。
 *
 * Persistence service for the company client registry + vault binding tables (outbound Travel
 * Rule automation scenario 1). Covers reads/writes to travel_rule_company_clients /
 * travel_rule_company_client_vaults, called by company-client-service.js (admin-side
 * orchestration) and company-outbound-service.js (webhook-side matching). Silently skipped /
 * returns empty results when the database is unavailable/not configured (console.warn) — same
 * convention as applicant-persistence-service.js and incoming-request-persistence-service.js.
 */
const dbClient = require('./db-client');

const CLIENT_COLUMNS = `id, external_user_id, fireblocks_workspace_id, sumsub_applicant_id,
  company_info, level_name, notify_email, kyb_status, status, env, created_at, updated_at`;

const CLIENT_COLUMNS_PREFIXED = `c.id, c.external_user_id, c.fireblocks_workspace_id, c.sumsub_applicant_id,
  c.company_info, c.level_name, c.notify_email, c.kyb_status, c.status, c.env, c.created_at, c.updated_at`;

/** 创建一条客户草稿记录（此时可能尚未拿到 sumsub_applicant_id） */
/** Creates a draft client row (sumsub_applicant_id may not be known yet at this point) */
async function createClient({ externalUserId, fireblocksWorkspaceId, companyInfo, levelName, notifyEmail, env }) {
  const result = await dbClient.query(
    `INSERT INTO travel_rule_company_clients
       (external_user_id, fireblocks_workspace_id, company_info, level_name, notify_email, env)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING ${CLIENT_COLUMNS}`,
    [externalUserId, fireblocksWorkspaceId, JSON.stringify(companyInfo || {}), levelName || null, notifyEmail || null, env || 'sandbox']
  );
  return result.rows[0];
}

/** 创建 Sumsub applicant 成功后回填 applicantId + 状态推进 */
/** Fills in the applicantId and advances status after the Sumsub applicant is successfully created */
async function markApplicantCreated(clientId, sumsubApplicantId) {
  const result = await dbClient.query(
    `UPDATE travel_rule_company_clients
     SET sumsub_applicant_id = $2, status = 'applicant_created', updated_at = NOW()
     WHERE id = $1
     RETURNING ${CLIENT_COLUMNS}`,
    [clientId, sumsubApplicantId]
  );
  return result.rows[0] || null;
}

/**
 * applicantReviewed webhook 回传后更新 KYB 审核状态；GREEN 时同时把 status 推进为 active。
 * 由 webhook 处理链路调用，数据库不可用/查询失败时只 console.warn 并返回 null，绝不抛出中断 webhook 处理。
 * Updates the KYB review status after the applicantReviewed webhook fires; also advances status to
 * active on GREEN. Called from the webhook handling chain — on DB unavailability/query failure,
 * only console.warn and return null, never throw and interrupt webhook processing.
 */
async function updateKybStatus(sumsubApplicantId, kybStatus) {
  if (!dbClient.isConfigured()) return null;
  try {
    // $2 显式 cast 成 VARCHAR：不 cast 时 Postgres 会因为同一个参数在 SET 赋值和 CASE WHEN 比较
    // 两处出现、推导出不同类型而报 "inconsistent types deduced for parameter $2"（已线上实测触发）
    // $2 explicitly cast to VARCHAR: without the cast, Postgres throws "inconsistent types deduced
    // for parameter $2" because the same parameter appears in both a SET assignment and a CASE
    // WHEN comparison, and it infers conflicting types for the two (reproduced in production)
    const result = await dbClient.query(
      `UPDATE travel_rule_company_clients
       SET kyb_status = $2::VARCHAR,
           status = CASE WHEN $2::VARCHAR = 'approved' THEN 'active' ELSE status END,
           updated_at = NOW()
       WHERE sumsub_applicant_id = $1
       RETURNING ${CLIENT_COLUMNS}`,
      [sumsubApplicantId, kybStatus]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Company Client Persist] 更新 KYB 状态失败 (applicantId=${sumsubApplicantId}):`, e.message);
    return null;
  }
}

/** 更新客户可编辑字段（notify_email / status / fireblocks_workspace_id） */
/** Updates the editable client fields (notify_email / status / fireblocks_workspace_id) */
async function updateClient(clientId, { notifyEmail, status, fireblocksWorkspaceId } = {}) {
  const fields = [];
  const params = [clientId];
  const push = (col, val) => { params.push(val); fields.push(`${col} = $${params.length}`); };

  if (notifyEmail !== undefined)             push('notify_email', notifyEmail);
  if (status !== undefined)                  push('status', status);
  if (fireblocksWorkspaceId !== undefined)   push('fireblocks_workspace_id', fireblocksWorkspaceId);
  if (!fields.length) return getClient(clientId);
  fields.push('updated_at = NOW()');

  const result = await dbClient.query(
    `UPDATE travel_rule_company_clients SET ${fields.join(', ')} WHERE id = $1 RETURNING ${CLIENT_COLUMNS}`,
    params
  );
  return result.rows[0] || null;
}

async function getClient(clientId) {
  const result = await dbClient.query(
    `SELECT ${CLIENT_COLUMNS} FROM travel_rule_company_clients WHERE id = $1`,
    [clientId]
  );
  return result.rows[0] || null;
}

async function listClients({ env, status, limit = 100 } = {}) {
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };
  if (env)    conditions.push(`env = ${push(env)}`);
  if (status) conditions.push(`status = ${push(status)}`);
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(parseInt(limit) || 100, 1), 500);

  const result = await dbClient.query(
    `SELECT ${CLIENT_COLUMNS} FROM travel_rule_company_clients ${where} ORDER BY created_at DESC LIMIT ${push(safeLimit)}`,
    params
  );
  return result.rows;
}

const VAULT_COLUMNS = `id, company_client_id, payment_type, fireblocks_vault_account_id, address,
  asset_id, currency_code, crypto_chain, full_name, valid_until, sub_type, created_at`;

/** 绑定一个 Sumsub Payment Method（cryptoWallet/bankCard/bankAccount/eWallet/other）到客户 */
/** Binds a Sumsub Payment Method (cryptoWallet/bankCard/bankAccount/eWallet/other) to a client */
async function addVaultBinding(clientId, {
  vaultAccountId, address, assetId, paymentType, currencyCode, cryptoChain, fullName, validUntil, subType,
}) {
  const result = await dbClient.query(
    `INSERT INTO travel_rule_company_client_vaults
       (company_client_id, payment_type, fireblocks_vault_account_id, address, asset_id,
        currency_code, crypto_chain, full_name, valid_until, sub_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (company_client_id, fireblocks_vault_account_id, address) DO UPDATE SET
       payment_type  = EXCLUDED.payment_type,
       asset_id      = EXCLUDED.asset_id,
       currency_code = EXCLUDED.currency_code,
       crypto_chain  = EXCLUDED.crypto_chain,
       full_name     = EXCLUDED.full_name,
       valid_until   = EXCLUDED.valid_until,
       sub_type      = EXCLUDED.sub_type
     RETURNING ${VAULT_COLUMNS}`,
    [
      clientId, paymentType || 'cryptoWallet', vaultAccountId || null, address || null, assetId || null,
      currencyCode || null, cryptoChain || null, fullName || null, validUntil || null, subType || null,
    ]
  );
  return result.rows[0];
}

async function listVaultBindings(clientId) {
  const result = await dbClient.query(
    `SELECT ${VAULT_COLUMNS}
     FROM travel_rule_company_client_vaults WHERE company_client_id = $1 ORDER BY created_at DESC`,
    [clientId]
  );
  return result.rows;
}

async function deleteVaultBinding(clientId, vaultBindingId) {
  await dbClient.query(
    `DELETE FROM travel_rule_company_client_vaults WHERE id = $1 AND company_client_id = $2`,
    [vaultBindingId, clientId]
  );
}

/**
 * 按 (workspaceId, vaultAccountId) 或 (workspaceId, address) 查找绑定的客户（未禁用）。
 * vaultAccountId 优先匹配，找不到再退回 address 匹配。
 * 由 fireblocks-transaction-service.js 的出金主流程调用，数据库不可用/查询失败时只 console.warn 并
 * 返回 null（等价于"未命中登记客户"），绝不抛出——否则会打断整条 Fireblocks webhook 处理链路。
 *
 * Looks up the bound (non-disabled) client by (workspaceId, vaultAccountId) or (workspaceId,
 * address). vaultAccountId is matched first, falling back to address matching. Called from the
 * outbound main flow in fireblocks-transaction-service.js — on DB unavailability/query failure,
 * only console.warn and return null (equivalent to "no registered client match"), never throw,
 * since that would break the entire Fireblocks webhook processing chain.
 */
async function findClientByVaultOrAddress(workspaceId, vaultAccountId, address) {
  if (!dbClient.isConfigured()) return null;
  try {
    if (vaultAccountId) {
      const byVault = await dbClient.query(
        `SELECT ${CLIENT_COLUMNS_PREFIXED}
         FROM travel_rule_company_clients c
         JOIN travel_rule_company_client_vaults v ON v.company_client_id = c.id
         WHERE c.fireblocks_workspace_id = $1 AND v.fireblocks_vault_account_id = $2 AND c.status != 'disabled'
         LIMIT 1`,
        [workspaceId, vaultAccountId]
      );
      if (byVault.rows.length) return byVault.rows[0];
    }
    if (address) {
      const byAddress = await dbClient.query(
        `SELECT ${CLIENT_COLUMNS_PREFIXED}
         FROM travel_rule_company_clients c
         JOIN travel_rule_company_client_vaults v ON v.company_client_id = c.id
         WHERE c.fireblocks_workspace_id = $1 AND v.address = $2 AND c.status != 'disabled'
         LIMIT 1`,
        [workspaceId, address]
      );
      if (byAddress.rows.length) return byAddress.rows[0];
    }
    return null;
  } catch (e) {
    console.warn(`[Company Client Persist] findClientByVaultOrAddress 查询失败 (workspaceId=${workspaceId}):`, e.message);
    return null;
  }
}

module.exports = {
  createClient,
  markApplicantCreated,
  updateKybStatus,
  updateClient,
  getClient,
  listClients,
  addVaultBinding,
  listVaultBindings,
  deleteVaultBinding,
  findClientByVaultOrAddress,
};
