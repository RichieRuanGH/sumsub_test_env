'use strict';
/**
 * 交易对手地址簿服务：手动维护的对手方身份 + 钱包地址 + 所属 Workspace + 关联本公司客户，
 * 供出/入金各手动表单下拉选择、自动填充。纯本地表 CRUD，不涉及任何 Sumsub API 调用，
 * 因此不像 company-client-service.js 那样需要 persistence/business-logic 两层拆分，
 * 单文件即可（与 vasp-directory-service.js、wallet-address-service.js 的简单封装风格一致）。
 *
 * Counterparty address book service: manually maintained counterparty identity + wallet address +
 * owning Workspace + linked company client, for the outbound/inbound manual forms to select from
 * a dropdown and auto-fill. Pure local-table CRUD with no Sumsub API calls involved, so unlike
 * company-client-service.js it doesn't need a persistence/business-logic split — a single file is
 * enough (matching the simple wrapping style of vasp-directory-service.js / wallet-address-service.js).
 */
const dbClient = require('./db-client');

const COLUMNS = `id, label, counterparty_type, counterparty_info, ceo_info, wallet_address,
  currency_code, crypto_chain, vasp_internal_id, fireblocks_workspace_id, company_client_id, env,
  notes, created_at, updated_at`;

/**
 * 校验并规整可选的 CEO 信息（仅 company 类型的对手方有意义）。未填直接返回 null，
 * 跳过整个 CEO 字段（选填）；一旦填了 firstName/lastName 中任意一个就要求两者都填。
 * nameType 固定写死为 "birthName"，不接受调用方传入的其它值。
 *
 * Validates and normalizes the optional CEO info (only meaningful for company-type
 * counterparties). Returns null outright when omitted — the whole CEO field is optional; once
 * either firstName/lastName is provided, both are required. nameType is hardcoded to "birthName",
 * never accepting any other caller-supplied value.
 */
function buildCeoInfo(ceo) {
  if (!ceo || (!ceo.firstName && !ceo.lastName)) return null;
  if (!ceo.firstName || !ceo.lastName) throw new Error('ceo.firstName/lastName 需同时填写（或都不填）/ ceo.firstName/lastName must both be provided (or both omitted)');
  return {
    firstName: ceo.firstName,
    firstNameEn: ceo.firstNameEn || ceo.firstName,
    lastName: ceo.lastName,
    lastNameEn: ceo.lastNameEn || ceo.lastName,
    nameType: 'birthName',
  };
}

async function createEntry({
  label, counterpartyType, counterpartyInfo, ceo, walletAddress, currencyCode, cryptoChain,
  vaspInternalId, fireblocksWorkspaceId, companyClientId, env, notes,
}) {
  if (!walletAddress) throw new Error('walletAddress is required');
  const ceoInfo = buildCeoInfo(ceo);
  const result = await dbClient.query(
    `INSERT INTO travel_rule_counterparty_directory
       (label, counterparty_type, counterparty_info, ceo_info, wallet_address, currency_code,
        crypto_chain, vasp_internal_id, fireblocks_workspace_id, company_client_id, env, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING ${COLUMNS}`,
    [
      label || null,
      counterpartyType === 'company' ? 'company' : 'individual',
      JSON.stringify(counterpartyInfo || {}),
      ceoInfo ? JSON.stringify(ceoInfo) : null,
      walletAddress,
      currencyCode || null,
      cryptoChain || null,
      vaspInternalId || null,
      fireblocksWorkspaceId || null,
      companyClientId || null,
      env || 'sandbox',
      notes || null,
    ]
  );
  return result.rows[0];
}

async function listEntries({ workspaceId, companyClientId, type, env, q, limit = 200 } = {}) {
  if (!dbClient.isConfigured()) return [];
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };

  if (workspaceId)     conditions.push(`fireblocks_workspace_id = ${push(workspaceId)}`);
  if (companyClientId) conditions.push(`company_client_id = ${push(companyClientId)}`);
  if (type)            conditions.push(`counterparty_type = ${push(type)}`);
  if (env)             conditions.push(`env = ${push(env)}`);
  if (q) {
    const p = push(`%${q}%`);
    conditions.push(`(label ILIKE ${p} OR wallet_address ILIKE ${p} OR counterparty_info::text ILIKE ${p})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(parseInt(limit) || 200, 1), 500);

  try {
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_counterparty_directory ${where} ORDER BY updated_at DESC LIMIT ${push(safeLimit)}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Counterparty Directory] 查询列表失败:', e.message);
    return [];
  }
}

async function getEntry(id) {
  const result = await dbClient.query(
    `SELECT ${COLUMNS} FROM travel_rule_counterparty_directory WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

async function updateEntry(id, patch = {}) {
  const fields = [];
  const params = [id];
  const push = (col, val) => { params.push(val); fields.push(`${col} = $${params.length}`); };

  if (patch.label !== undefined)                 push('label', patch.label || null);
  if (patch.counterpartyType !== undefined)      push('counterparty_type', patch.counterpartyType === 'company' ? 'company' : 'individual');
  if (patch.counterpartyInfo !== undefined)      push('counterparty_info', JSON.stringify(patch.counterpartyInfo || {}));
  if (patch.ceo !== undefined)                   { const ceoInfo = buildCeoInfo(patch.ceo); push('ceo_info', ceoInfo ? JSON.stringify(ceoInfo) : null); }
  if (patch.walletAddress !== undefined)         push('wallet_address', patch.walletAddress);
  if (patch.currencyCode !== undefined)          push('currency_code', patch.currencyCode || null);
  if (patch.cryptoChain !== undefined)           push('crypto_chain', patch.cryptoChain || null);
  if (patch.vaspInternalId !== undefined)        push('vasp_internal_id', patch.vaspInternalId || null);
  if (patch.fireblocksWorkspaceId !== undefined) push('fireblocks_workspace_id', patch.fireblocksWorkspaceId || null);
  if (patch.companyClientId !== undefined)       push('company_client_id', patch.companyClientId || null);
  if (patch.notes !== undefined)                 push('notes', patch.notes || null);
  if (!fields.length) return getEntry(id);
  fields.push('updated_at = NOW()');

  const result = await dbClient.query(
    `UPDATE travel_rule_counterparty_directory SET ${fields.join(', ')} WHERE id = $1 RETURNING ${COLUMNS}`,
    params
  );
  return result.rows[0] || null;
}

async function deleteEntry(id) {
  await dbClient.query(`DELETE FROM travel_rule_counterparty_directory WHERE id = $1`, [id]);
}

/**
 * 按钱包地址 + env 查找地址簿条目（对应表上的 UNIQUE(wallet_address, env) 约束，最多一条）。
 * 供入金自动化流程调用：来账的发送方地址命中地址簿时，直接复用已登记的对手方身份
 * （姓名/公司名 + VASP internalId），不要求该条目关联本公司客户（company_client_id 可为空）。
 * 数据库不可用/查询失败时返回 null（等价于"未命中"），绝不抛出——避免打断 Fireblocks webhook 处理链路。
 *
 * Looks up a directory entry by wallet address + env (matches the table's UNIQUE(wallet_address,
 * env) constraint, at most one row). Called by the inbound automation flow: when an incoming
 * deposit's sender address matches an entry in the directory, its already-registered counterparty
 * identity (name/company name + VASP internalId) is reused directly — the entry does NOT need to be
 * linked to a registered company client (company_client_id may be null). Returns null when the
 * database is unavailable/the query fails (equivalent to "no match") — never throws, to avoid
 * breaking the Fireblocks webhook processing chain.
 */
async function findEntryByWallet(walletAddress, env) {
  if (!dbClient.isConfigured() || !walletAddress) return null;
  try {
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_counterparty_directory WHERE wallet_address = $1 AND env = $2 LIMIT 1`,
      [walletAddress, env || 'sandbox']
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn('[Counterparty Directory] findEntryByWallet 查询失败:', e.message);
    return null;
  }
}

module.exports = { createEntry, listEntries, getEntry, updateEntry, deleteEntry, findEntryByWallet };
