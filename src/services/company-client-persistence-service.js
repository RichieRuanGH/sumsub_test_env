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
  company_info, level_name, notify_email, whitelist_notify_email, source_key, kyb_status, status, env, created_at, updated_at`;

const CLIENT_COLUMNS_PREFIXED = `c.id, c.external_user_id, c.fireblocks_workspace_id, c.sumsub_applicant_id,
  c.company_info, c.level_name, c.notify_email, c.whitelist_notify_email, c.source_key, c.kyb_status, c.status, c.env, c.created_at, c.updated_at`;

/** 创建一条客户草稿记录（此时可能尚未拿到 sumsub_applicant_id） */
/** Creates a draft client row (sumsub_applicant_id may not be known yet at this point) */
async function createClient({ externalUserId, fireblocksWorkspaceId, companyInfo, levelName, notifyEmail, whitelistNotifyEmail, sourceKey, env }) {
  const result = await dbClient.query(
    `INSERT INTO travel_rule_company_clients
       (external_user_id, fireblocks_workspace_id, company_info, level_name, notify_email, whitelist_notify_email, source_key, env)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING ${CLIENT_COLUMNS}`,
    [externalUserId, fireblocksWorkspaceId, JSON.stringify(companyInfo || {}), levelName || null, notifyEmail || null, whitelistNotifyEmail || null, sourceKey || null, env || 'sandbox']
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

/** 更新客户可编辑字段（notify_email / whitelist_notify_email / source_key / status / fireblocks_workspace_id） */
/** Updates the editable client fields (notify_email / whitelist_notify_email / source_key / status / fireblocks_workspace_id) */
async function updateClient(clientId, { notifyEmail, whitelistNotifyEmail, sourceKey, status, fireblocksWorkspaceId } = {}) {
  const fields = [];
  const params = [clientId];
  const push = (col, val) => { params.push(val); fields.push(`${col} = $${params.length}`); };

  if (notifyEmail !== undefined)             push('notify_email', notifyEmail);
  if (whitelistNotifyEmail !== undefined)    push('whitelist_notify_email', whitelistNotifyEmail || null);
  if (sourceKey !== undefined)               push('source_key', sourceKey || null);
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

/**
 * 解除某个 workspace 名下全部本公司客户的绑定关系——由 Fireblocks workspace 删除路由在移除凭证
 * 后一并调用（用户已确认这个联动语义，2026-08-08）：
 *   1. 清空这些客户的 fireblocks_workspace_id（不删除客户本身，只是失去 workspace 归属，需要
 *      运营后续手动重新绑定到一个新/其它 workspace）
 *   2. 一并删除这些客户名下的 Vault 绑定（travel_rule_company_client_vaults）——这些绑定记的
 *      fireblocks_vault_account_id 是该 workspace 专属的 Fireblocks Vault 账户 ID，脱离了这个
 *      workspace 的凭证就再也无法解析/使用，即使客户之后被重新绑定到另一个 workspace，这些旧
 *      vault account id 大概率对新 workspace 毫无意义，必须重新走一遍"🔗 Vault/Payment 绑定"
 *      （步骤3）
 * 全程包在一个事务里；返回被解绑的 clientId 列表，供路由层告知调用方"这些客户需要重新绑定"。
 *
 * Unbinds every company client under a workspace — called by the Fireblocks workspace-deletion
 * route right after removing the credentials (user confirmed this cascading semantics,
 * 2026-08-08):
 *   1. Clears these clients' fireblocks_workspace_id (the clients themselves are not deleted, they
 *      just lose their workspace association and need an operator to manually rebind them to a
 *      new/different workspace afterward)
 *   2. Also deletes these clients' Vault bindings (travel_rule_company_client_vaults) — those
 *      bindings' fireblocks_vault_account_id values are Fireblocks Vault account IDs specific to
 *      this workspace; once its credentials are gone they can never be resolved/used again, and
 *      even if the client later gets rebound to a different workspace, those old vault account ids
 *      are almost certainly meaningless there — the "🔗 Vault/Payment Binding" step (step 3) has
 *      to be redone from scratch
 * Wrapped in one transaction; returns the list of unbound clientIds, for the route layer to report
 * back "these clients need to be rebound".
 */
async function unbindWorkspace(workspaceId) {
  const pool = dbClient.getService().getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const affected = await client.query(
      `SELECT id FROM travel_rule_company_clients WHERE fireblocks_workspace_id = $1`,
      [workspaceId]
    );
    const clientIds = affected.rows.map(r => r.id);
    if (clientIds.length) {
      await client.query(
        `DELETE FROM travel_rule_company_client_vaults WHERE company_client_id = ANY($1::int[])`,
        [clientIds]
      );
      await client.query(
        `UPDATE travel_rule_company_clients SET fireblocks_workspace_id = NULL, updated_at = NOW()
         WHERE id = ANY($1::int[])`,
        [clientIds]
      );
    }
    await client.query('COMMIT');
    return clientIds;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/**
 * 硬删除一个本公司客户，级联清理引用它的三张表（用户已确认接受这个语义，2026-08-07）：
 *   travel_rule_company_client_vaults（Vault 绑定）→ 一并删除
 *   travel_rule_automation_events（自动化事件历史）→ 一并删除
 *   travel_rule_counterparty_directory（地址簿关联）→ 只解除 company_client_id 关联，条目本身保留
 *     （地址簿条目是独立的"已知对手方身份"登记，不因为它曾经关联过某个已删除的本公司客户就该
 *     跟着消失——这与 vaults/automation_events 是这个客户"专属"的从属数据不同）
 * 三张表的外键都是 NO ACTION（无级联），直接 DELETE 父行会报错，因此这里手动按顺序清理、
 * 全程包在一个事务里（任一步失败整体回滚，不会留下"关联表清了一半、主表还在"的中间状态）。
 *
 * Hard-deletes a company client, cascading cleanup across the three tables that reference it (user
 * confirmed accepting this semantics, 2026-08-07):
 *   travel_rule_company_client_vaults (Vault bindings) → deleted along with it
 *   travel_rule_automation_events (automation event history) → deleted along with it
 *   travel_rule_counterparty_directory (directory linkage) → only unlinks company_client_id, the
 *     entry itself is kept (a directory entry is an independent "known counterparty identity"
 *     record — it shouldn't disappear just because it once linked to a now-deleted company client,
 *     unlike vaults/automation_events which are this client's own subordinate data)
 * All three tables' foreign keys are NO ACTION (no cascade), so a plain DELETE on the parent row
 * would fail — cleaned up manually in order here, wrapped in one transaction (any step failing
 * rolls back the whole thing, never leaving a half-cleaned intermediate state).
 */
async function deleteClient(clientId) {
  const pool = dbClient.getService().getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM travel_rule_company_client_vaults WHERE company_client_id = $1`, [clientId]);
    await client.query(`DELETE FROM travel_rule_automation_events WHERE company_client_id = $1`, [clientId]);
    await client.query(`UPDATE travel_rule_counterparty_directory SET company_client_id = NULL WHERE company_client_id = $1`, [clientId]);
    const result = await client.query(`DELETE FROM travel_rule_company_clients WHERE id = $1 RETURNING id`, [clientId]);
    await client.query('COMMIT');
    return result.rows.length > 0;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function getClient(clientId) {
  const result = await dbClient.query(
    `SELECT ${CLIENT_COLUMNS} FROM travel_rule_company_clients WHERE id = $1`,
    [clientId]
  );
  return result.rows[0] || null;
}

/**
 * 按 sumsub_applicant_id 查找客户——供"导入已有客户"功能在导入前做去重校验用
 * （DB 上 sumsub_applicant_id 本身有 UNIQUE 约束，这里只是提前查出来给一个更友好的报错，
 * 而不是让调用方直接吃一个原始的 Postgres 唯一约束冲突异常）。数据库不可用/查询失败时返回
 * null（等价于"未找到"），不抛出。
 *
 * Looks up a client by sumsub_applicant_id — used by the "import existing client" feature to
 * dedupe before importing (sumsub_applicant_id already has a UNIQUE constraint at the DB level;
 * this just surfaces the check early with a friendlier error message instead of letting the caller
 * hit a raw Postgres unique-violation exception). Returns null on DB unavailability/query failure
 * (equivalent to "not found"), never throws.
 */
async function findClientByApplicantId(sumsubApplicantId) {
  if (!dbClient.isConfigured() || !sumsubApplicantId) return null;
  try {
    const result = await dbClient.query(
      `SELECT ${CLIENT_COLUMNS} FROM travel_rule_company_clients WHERE sumsub_applicant_id = $1`,
      [sumsubApplicantId]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Company Client Persist] findClientByApplicantId 查询失败 (applicantId=${sumsubApplicantId}):`, e.message);
    return null;
  }
}

/**
 * 按 external_user_id 查找客户——供 unhosted-wallet-service.js 在 onHold webhook 到达时，
 * 用 Sumsub KYT 交易详情里的 externalUserId 反查这笔交易的发起人是否是已登记的本公司客户
 * （不管这笔交易当初是从"直接提交"面板、还是"公司出金自动化"提交的，只要 externalUserId
 * 对得上就能命中——onHold webhook 本身不会告诉我们交易最初经由项目里哪个入口提交）。
 * external_user_id 在表上有 UNIQUE 约束，最多命中一条。数据库不可用/查询失败时返回 null
 * （等价于"未找到"），不抛出。
 *
 * Looks up a client by external_user_id — used by unhosted-wallet-service.js when an onHold
 * webhook arrives, to reverse-lookup whether that transaction's sender (via the externalUserId on
 * the Sumsub KYT transaction detail) is a registered company client (regardless of whether the
 * transaction was originally submitted via the "direct submit" panel or the "company outbound
 * automation" flow — the onHold webhook itself doesn't tell us which entry point originated it, so
 * external_user_id is the only reliable link back). external_user_id has a UNIQUE constraint on the
 * table, so at most one row matches. Returns null on DB unavailability/query failure (equivalent to
 * "not found"), never throws.
 */
async function findClientByExternalUserId(externalUserId) {
  if (!dbClient.isConfigured() || !externalUserId) return null;
  try {
    const result = await dbClient.query(
      `SELECT ${CLIENT_COLUMNS} FROM travel_rule_company_clients WHERE external_user_id = $1`,
      [externalUserId]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Company Client Persist] findClientByExternalUserId 查询失败 (externalUserId=${externalUserId}):`, e.message);
    return null;
  }
}

/**
 * 按 externalUserId 查本公司客户的 sourceKey，供提交 Travel Rule 交易时填入请求体顶层 sourceKey。
 * 未关联到本公司客户、或该客户没配置 sourceKey，都返回 null（调用方据此不提交该参数）。
 * 数据库不可用 / 查询失败时同样返回 null 并只打警告——绝不能因为查不到 sourceKey 而阻断提交本身。
 *
 * Looks up a company client's sourceKey by externalUserId, to fill the top-level sourceKey in the
 * request body when submitting a Travel Rule transaction. Returns null when no company client is
 * associated or that client has no sourceKey configured (the caller omits the parameter on null).
 * Also returns null with only a warning on database unavailability / query failure — failing to find
 * a sourceKey must never block the submission itself.
 */
async function findSourceKeyByExternalUserId(externalUserId) {
  if (!dbClient.isConfigured() || !externalUserId) return null;
  try {
    const result = await dbClient.query(
      `SELECT source_key FROM travel_rule_company_clients WHERE external_user_id = $1`,
      [externalUserId]
    );
    const key = result.rows[0]?.source_key;
    return key && String(key).trim() ? String(key).trim() : null;
  } catch (e) {
    console.warn(`[Company Client Persist] findSourceKeyByExternalUserId 查询失败 (externalUserId=${externalUserId}):`, e.message);
    return null;
  }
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

/**
 * 列出绑定到某个 Fireblocks workspace 的全部未禁用本公司客户——供 `vault_account.asset.added`
 * webhook 自动绑定判断"该 workspace 是否只绑定了唯一的本公司客户"用（只有唯一一个才自动绑定
 * Vault/Payment，绑定了不止一个则交给人工判断该笔新资产该归属哪一个客户，见
 * company-client-service.js 的 handleVaultAssetAddedWebhook()）。数据库不可用/查询失败时只
 * console.warn 并返回空数组（等价于"未找到可自动绑定的客户"），绝不抛出中断 webhook 处理。
 *
 * Lists every non-disabled company client bound to a given Fireblocks workspace — used by the
 * `vault_account.asset.added` webhook's auto-bind decision ("is this workspace bound to exactly one
 * company client?"). Only exactly one triggers an automatic Vault/Payment bind; more than one is
 * left for an operator to decide who the new asset belongs to (see handleVaultAssetAddedWebhook()
 * in company-client-service.js). On DB unavailability/query failure, only console.warn and return
 * an empty array (equivalent to "no auto-bindable client found"), never throw, since that would
 * break the entire webhook processing chain.
 */
async function listClientsByWorkspace(workspaceId) {
  if (!dbClient.isConfigured() || !workspaceId) return [];
  try {
    const result = await dbClient.query(
      `SELECT ${CLIENT_COLUMNS} FROM travel_rule_company_clients
       WHERE fireblocks_workspace_id = $1 AND status != 'disabled'`,
      [workspaceId]
    );
    return result.rows;
  } catch (e) {
    console.warn(`[Company Client Persist] listClientsByWorkspace 查询失败 (workspaceId=${workspaceId}):`, e.message);
    return [];
  }
}

const VAULT_COLUMNS = `id, company_client_id, payment_type, fireblocks_vault_account_id, address,
  asset_id, currency_code, crypto_chain, full_name, valid_until, sub_type, created_at`;

/**
 * 绑定一个 Sumsub Payment Method（cryptoWallet/bankCard/bankAccount/eWallet/other）到客户。
 * ON CONFLICT 目标匹配 uq_tr_company_client_vaults_binding 索引（含 COALESCE(currency_code,'')，
 * 见 docker/init_company_client_vaults_asset_dedup.sql）——同一个地址在 Fireblocks 里可能同时
 * 承载多种资产（典型是 EVM 系链），去重必须按 (client, vault_account, address, 资产) 四个维度，
 * 不能只按前三个维度，否则给同一地址绑定第二种资产时会直接覆盖第一条记录，"手动添加 Payment"
 * 列表因此只会显示得出最后绑的那一种资产。
 * Binds a Sumsub Payment Method (cryptoWallet/bankCard/bankAccount/eWallet/other) to a client.
 * The ON CONFLICT target matches the uq_tr_company_client_vaults_binding index (which includes
 * COALESCE(currency_code, '') — see docker/init_company_client_vaults_asset_dedup.sql): the same
 * address can carry multiple assets in Fireblocks (typically EVM-family chains), so dedup must be on
 * all four of (client, vault_account, address, asset), not just the first three — otherwise binding a
 * second asset to the same address would overwrite the first record outright, and the "manually add
 * Payment" list would only ever show whichever asset was bound most recently.
 */
async function addVaultBinding(clientId, {
  vaultAccountId, address, assetId, paymentType, currencyCode, cryptoChain, fullName, validUntil, subType,
}) {
  const result = await dbClient.query(
    `INSERT INTO travel_rule_company_client_vaults
       (company_client_id, payment_type, fireblocks_vault_account_id, address, asset_id,
        currency_code, crypto_chain, full_name, valid_until, sub_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (company_client_id, fireblocks_vault_account_id, address, COALESCE(currency_code, '')) DO UPDATE SET
       payment_type  = EXCLUDED.payment_type,
       asset_id      = EXCLUDED.asset_id,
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

/**
 * 判断"这个 vault 账户下的这一个具体资产"是否已经登记过绑定——账户、地址、资产三个维度都匹配
 * 才算命中。不比较 crypto_chain（网络展示名）——见下方 2026-08-26 的修正说明。
 *
 * 用于替代 handleVaultAssetAddedWebhook() 里原来复用 findClientByVaultOrAddress() 做的"已绑定"
 * 判断——那个函数是为出/入金主流程"这个 vault 账户/地址整体属于哪个客户"这个所有权问题设计的，
 * 按 vaultAccountId 或 address 任一匹配即可命中，这在所有权判断场景下是对的（同一 vault 账户
 * 不管转的是哪种资产，都属于同一个客户）。但用来判断"这一次新增的资产是否需要新建 Sumsub 支付
 * 绑定"就太粗了：Fireblocks 里同一个 vault 账户可以同时挂载多种资产（这份表本身的唯一约束
 * `(company_client_id, fireblocks_vault_account_id, address)` 也印证了这一点——地址级别去重，
 * 不是账户级别），只按 vaultAccountId 匹配会把"账户下其它资产已经绑过"误判成"这个新资产也绑过"，
 * 导致新资产的 Sumsub 绑定被跳过（2026-08-26 排查一次 XRP_TEST 新增 webhook 未自动绑定时发现）。
 *
 * 2026-08-26 修正：最初版本还要求 crypto_chain（网络）一起匹配，实测发现会引入新的漏判——
 * crypto_chain 在这个项目里不是稳定标识：手动"从缓存批量绑定"路径把它写成 Fireblocks 原始
 * assetId（如 "BTC_TEST"），而这条自动绑定路径把它写成 getAssetDetails() 实时解析出的人类可读
 * 网络名（如 "Test Bitcoin"）——同一个资产因为走的路径不同，落库的 crypto_chain 字面值不一样，
 * 四个维度精确匹配就会把"其实已经绑过"误判成"没绑过"，重复调用一次 Sumsub 关联接口（实测复现：
 * 对已手动绑定的 BTC_TEST 重放一次 webhook，因为 crypto_chain 对不上而被误判成新资产，多绑了
 * 一条重复的 Sumsub payment）。改为只匹配账户+地址+currency_code：currency_code 存的就是
 * Fireblocks 原始 assetId（如 "USDC_ETH" 和 "USDC_TRX" 本身就是两个不同的 assetId），这一个字段
 * 本身已经完整承载了"资产+所在网络"这个复合维度，不需要再叠加一个不稳定的展示字段。
 *
 * Determines whether "this specific asset under this vault account" already has a registered
 * binding — account, address, and asset must all match. Does NOT compare crypto_chain (a network
 * display label) — see the 2026-08-26 correction note below.
 *
 * Replaces the "already bound" check that handleVaultAssetAddedWebhook() used to reuse
 * findClientByVaultOrAddress() for — that function was designed to answer the outbound/inbound main
 * flow's ownership question ("which client does this vault account/address as a whole belong to"),
 * where matching on either vaultAccountId or address alone is correct (the same vault account
 * belongs to the same client regardless of which asset moves through it). Reusing it to decide
 * "does this newly-added asset need a new Sumsub payment binding" was too coarse: a single
 * Fireblocks vault account can carry multiple assets at once (this table's own unique constraint,
 * `(company_client_id, fireblocks_vault_account_id, address)`, confirms this — dedup is scoped to
 * address, not account), so matching on vaultAccountId alone mistook "some other asset on this
 * account is already bound" for "this new asset is already bound too," silently skipping the new
 * asset's Sumsub binding (found 2026-08-26 while debugging an XRP_TEST asset-added webhook that
 * never got auto-bound).
 *
 * 2026-08-26 correction: the first version also required crypto_chain (network) to match, which in
 * practice introduced a new false-negative — crypto_chain isn't a stable identifier in this
 * codebase: the manual "bulk bind from cache" path stores it as Fireblocks' raw assetId (e.g.
 * "BTC_TEST"), while this auto-bind path stores it as the human-readable network name resolved live
 * via getAssetDetails() (e.g. "Test Bitcoin") — the same asset ends up with different crypto_chain
 * literals depending on which path bound it, so exact-matching on all four fields mistook "actually
 * already bound" for "not yet bound," triggering a duplicate Sumsub linking call (reproduced: replaying
 * a webhook for an already manually-bound BTC_TEST asset was misjudged as new because crypto_chain
 * didn't match, adding a redundant duplicate Sumsub payment). Narrowed to account + address +
 * currency_code only: currency_code holds Fireblocks' raw assetId (e.g. "USDC_ETH" and "USDC_TRX" are
 * already distinct assetIds), which alone fully captures the "asset + its specific network" composite
 * dimension — no need to also require an unstable display-label field to match.
 */
async function findExistingVaultAssetBinding(workspaceId, vaultAccountId, address, currencyCode) {
  if (!dbClient.isConfigured() || !vaultAccountId || !address) return null;
  try {
    const result = await dbClient.query(
      `SELECT ${CLIENT_COLUMNS_PREFIXED}
       FROM travel_rule_company_clients c
       JOIN travel_rule_company_client_vaults v ON v.company_client_id = c.id
       WHERE c.fireblocks_workspace_id = $1
         AND v.fireblocks_vault_account_id = $2
         AND v.address = $3
         AND v.currency_code = $4
         AND c.status != 'disabled'
       LIMIT 1`,
      [workspaceId, vaultAccountId, address, currencyCode]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Company Client Persist] findExistingVaultAssetBinding 查询失败 (workspaceId=${workspaceId}):`, e.message);
    return null;
  }
}

module.exports = {
  createClient,
  markApplicantCreated,
  updateKybStatus,
  updateClient,
  deleteClient,
  unbindWorkspace,
  getClient,
  listClients,
  listClientsByWorkspace,
  findClientByApplicantId,
  findClientByExternalUserId,
  findSourceKeyByExternalUserId,
  addVaultBinding,
  listVaultBindings,
  deleteVaultBinding,
  findClientByVaultOrAddress,
  findExistingVaultAssetBinding,
};
