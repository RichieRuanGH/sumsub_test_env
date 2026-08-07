'use strict';
/**
 * Sumsub 多租户 API 凭证管理（sumsub_credentials 表）+ Fireblocks Workspace 绑定
 * （fireblocks_workspace_sumsub_bindings 表）。
 *
 * 数据库未配置时全部只读方法返回空结果/null，写方法抛错——凭证管理本身依赖数据库持久化，
 * 这一点与项目里其它"数据库不可用则静默跳过、不影响 Sumsub/Fireblocks 主流程"的旁路服务
 * （如 applicant-persistence-service.js）不同：凭证是主流程解析 Sumsub 身份的必要输入之一，
 * 静默跳过反而会导致用错凭证，所以这里选择快速失败。
 *
 * Sumsub multi-tenant API credential management (sumsub_credentials table) + Fireblocks
 * Workspace binding (fireblocks_workspace_sumsub_bindings table).
 *
 * When the database isn't configured, read methods return empty/null and write methods throw —
 * unlike side-path services elsewhere in the project (e.g. applicant-persistence-service.js)
 * that silently skip when the DB is unavailable so as not to affect the main Sumsub/Fireblocks
 * flow, credentials ARE an input the main flow needs to resolve Sumsub identity correctly, so
 * silently skipping here would risk using the wrong credential — failing fast is safer.
 */
const dbClient = require('./db-client');
const crypto = require('./credential-crypto');

const COLUMN_NAMES = [
  'id', 'client_id', 'env', 'label', 'api_url', 'app_token', 'secret_key_enc', 'webhook_secret_enc',
  'is_default', 'is_active', 'created_at', 'updated_at',
];
const COLUMNS = COLUMN_NAMES.join(', ');
const prefixedColumns = (alias) => COLUMN_NAMES.map((c) => `${alias}.${c}`).join(', ');

// 内存缓存：resolveForClientEnv 按 (clientId, env) 缓存解密后的凭证，写操作后失效。
// In-memory cache: resolveForClientEnv caches decrypted credentials by (clientId, env),
// invalidated on any write.
let cache = new Map();
function cacheKey(clientId, env) { return `${clientId}::${env}`; }
function invalidateCache() { cache = new Map(); }

// 惰性 require sumsub-client.js（避免模块加载期循环依赖：sumsub-client.js 不需要、也不应该
// 反过来 require 这个文件），写操作后使那边的同步 SumsubAuthService 缓存也失效。
// Lazily require sumsub-client.js (avoids a load-time circular dependency: sumsub-client.js
// doesn't need to, and shouldn't, require this file back) so its synchronous SumsubAuthService
// cache is also invalidated after a write here.
function invalidateAuthCache(clientId, env) {
  require('./sumsub-client').invalidateDynamicCredential(clientId, env);
}

// modules/src/database 的 DatabaseService 只暴露 query()，没有事务封装；这里按需直接拿底层
// pg Pool 手动 BEGIN/COMMIT/ROLLBACK（仅 is_default 的"至多一条"约束需要事务，其它查询用普通 query 即可）。
// modules/src/database's DatabaseService only exposes query(), no transaction wrapper; grab the
// underlying pg Pool directly here and BEGIN/COMMIT/ROLLBACK manually (only the "at most one
// is_default row" invariant needs a transaction, everything else uses plain query()).
async function withTransaction(fn) {
  const pool = dbClient.getService().getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

function toPublic(row) {
  return {
    id: row.id,
    clientId: row.client_id,
    env: row.env,
    label: row.label,
    apiUrl: row.api_url,
    appTokenMasked: crypto.mask(row.app_token),
    secretKeyMasked: row.secret_key_enc ? crypto.mask(crypto.decrypt(row.secret_key_enc)) : null,
    webhookSecretConfigured: !!row.webhook_secret_enc,
    isDefault: row.is_default,
    isActive: row.is_active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toResolved(row) {
  return {
    id: row.id,
    clientId: row.client_id,
    env: row.env,
    label: row.label,
    apiUrl: row.api_url,
    appToken: row.app_token,
    secretKey: crypto.decrypt(row.secret_key_enc),
    webhookSecret: row.webhook_secret_enc ? crypto.decrypt(row.webhook_secret_enc) : null,
  };
}

/** 列出全部凭证（掩码），供设置面板/各处下拉框使用 */
async function list({ activeOnly } = {}) {
  if (!dbClient.isConfigured()) return [];
  const where = activeOnly ? 'WHERE is_active = true' : '';
  const result = await dbClient.query(
    `SELECT ${COLUMNS} FROM sumsub_credentials ${where} ORDER BY client_id, env`
  );
  return result.rows.map(toPublic);
}

async function getById(id) {
  if (!dbClient.isConfigured()) return null;
  const result = await dbClient.query(`SELECT ${COLUMNS} FROM sumsub_credentials WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

/** 新增一条凭证；isDefault=true 时在同一事务里把其它行的 is_default 清掉 */
async function create(input) {
  if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法保存 Sumsub 凭证');
  const { clientId, env, label, apiUrl, appToken, secretKey, webhookSecret, isDefault } = input;
  if (!clientId || !env || !appToken || !secretKey) {
    throw new Error('clientId/env/appToken/secretKey 均为必填');
  }
  if (!['sandbox', 'production'].includes(env)) {
    throw new Error(`env 必须是 sandbox 或 production，收到 "${env}"`);
  }

  return withTransaction(async (client) => {
    if (isDefault) {
      await client.query(`UPDATE sumsub_credentials SET is_default = false WHERE is_default = true`);
    }
    const result = await client.query(
      `INSERT INTO sumsub_credentials
         (client_id, env, label, api_url, app_token, secret_key_enc, webhook_secret_enc, is_default)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING ${COLUMNS}`,
      [
        clientId, env, label || null, apiUrl || 'https://api.sumsub.com',
        appToken, crypto.encrypt(secretKey),
        webhookSecret ? crypto.encrypt(webhookSecret) : null,
        !!isDefault,
      ]
    );
    invalidateCache();
    invalidateAuthCache(clientId, env);
    return toPublic(result.rows[0]);
  });
}

/** 更新一条凭证；secretKey/webhookSecret 传空/undefined 代表不修改 */
async function update(id, input) {
  if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法保存 Sumsub 凭证');
  const existing = await getById(id);
  if (!existing) throw new Error(`凭证 id=${id} 不存在`);

  const { label, apiUrl, appToken, secretKey, webhookSecret, isDefault, isActive } = input;
  return withTransaction(async (client) => {
    if (isDefault) {
      await client.query(`UPDATE sumsub_credentials SET is_default = false WHERE is_default = true AND id != $1`, [id]);
    }
    const result = await client.query(
      `UPDATE sumsub_credentials SET
         label = $1, api_url = $2, app_token = $3,
         secret_key_enc = $4, webhook_secret_enc = $5,
         is_default = $6, is_active = $7, updated_at = NOW()
       WHERE id = $8
       RETURNING ${COLUMNS}`,
      [
        label !== undefined ? label : existing.label,
        apiUrl || existing.api_url,
        appToken || existing.app_token,
        secretKey ? crypto.encrypt(secretKey) : existing.secret_key_enc,
        webhookSecret !== undefined
          ? (webhookSecret ? crypto.encrypt(webhookSecret) : null)
          : existing.webhook_secret_enc,
        isDefault !== undefined ? !!isDefault : existing.is_default,
        isActive !== undefined ? !!isActive : existing.is_active,
        id,
      ]
    );
    invalidateCache();
    invalidateAuthCache(existing.client_id, existing.env);
    return toPublic(result.rows[0]);
  });
}

/**
 * 彻底删除一条凭证（硬删除，非 toggleActive 的软停用）。fireblocks_workspace_sumsub_bindings
 * 表的 credential_id 是 REFERENCES sumsub_credentials(id)（无 ON DELETE CASCADE），仍被某个
 * Fireblocks workspace 绑定时数据库会抛外键约束错误（23503）——这里捕获后转成中文提示，
 * 而不是让调用方看到裸的 Postgres 报错。
 * Hard-deletes a credential (distinct from toggleActive's soft deactivation).
 * fireblocks_workspace_sumsub_bindings.credential_id REFERENCES sumsub_credentials(id) with no
 * ON DELETE CASCADE, so deleting a credential still bound to a Fireblocks workspace raises a
 * foreign-key violation (23503) — caught here and turned into a friendly message instead of
 * surfacing the raw Postgres error to the caller.
 */
async function remove(id) {
  if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法删除 Sumsub 凭证');
  const existing = await getById(id);
  if (!existing) throw new Error(`凭证 id=${id} 不存在`);

  try {
    await dbClient.query(`DELETE FROM sumsub_credentials WHERE id = $1`, [id]);
  } catch (e) {
    if (e.code === '23503') {
      throw new Error('该凭证仍被 Fireblocks Workspace 绑定，请先在"FB Webhook"面板解除绑定后再删除');
    }
    throw e;
  }
  invalidateCache();
  invalidateAuthCache(existing.client_id, existing.env);
  return { id };
}

/**
 * 按 (clientId, env) 解析出完整凭证（含解密后的 secretKey）。供两处调用：
 * 1. sumsub-client.js 内部动态凭证层
 * 2. tr-routes.js 的 Sumsub webhook 接收器——按 payload 的 clientId + sandboxMode（布尔，
 *    true=沙盒/false=生产）精确定位这一条凭证再验签，取代旧版本"该 clientId 名下每条凭证的
 *    webhookSecret 都试一遍"的做法（2026-08-08 用户明确约定）
 * Resolves the full credential (including the decrypted secretKey) by (clientId, env). Two callers:
 * 1. sumsub-client.js's internal dynamic-credential layer
 * 2. tr-routes.js's Sumsub webhook receiver — pinpoints exactly one credential from the payload's
 *    clientId + sandboxMode (boolean, true=sandbox/false=production) before verifying, replacing
 *    the old "try every credential's webhookSecret registered under that clientId" approach
 *    (user-confirmed rule, 2026-08-08)
 */
async function resolveForClientEnv(clientId, env) {
  if (!dbClient.isConfigured() || !clientId || !env) return null;
  const key = cacheKey(clientId, env);
  if (cache.has(key)) return cache.get(key);

  const result = await dbClient.query(
    `SELECT ${COLUMNS} FROM sumsub_credentials WHERE client_id = $1 AND env = $2 AND is_active = true LIMIT 1`,
    [clientId, env]
  );
  const resolved = result.rows[0] ? toResolved(result.rows[0]) : null;
  cache.set(key, resolved);
  return resolved;
}

/** 按主键解析出完整凭证（含解密后的 secretKey），供出金优先级链(5a/5c)按用户选择的 id 直接取用 */
async function resolveById(id) {
  if (!dbClient.isConfigured() || !id) return null;
  const result = await dbClient.query(
    `SELECT ${COLUMNS} FROM sumsub_credentials WHERE id = $1 AND is_active = true`,
    [id]
  );
  return result.rows[0] ? toResolved(result.rows[0]) : null;
}

/** 系统默认兜底凭证（设置面板里勾选的那一条），查不到返回 null（调用方退回 .env 静态配置） */
async function getDefault() {
  if (!dbClient.isConfigured()) return null;
  const result = await dbClient.query(
    `SELECT ${COLUMNS} FROM sumsub_credentials WHERE is_default = true AND is_active = true LIMIT 1`
  );
  return result.rows[0] ? toResolved(result.rows[0]) : null;
}

/** Workspace -> 绑定的 Sumsub 凭证；未绑定返回 null */
async function resolveForWorkspace(workspaceId) {
  if (!dbClient.isConfigured() || !workspaceId) return null;
  const result = await dbClient.query(
    `SELECT ${prefixedColumns('c')}
       FROM fireblocks_workspace_sumsub_bindings b
       JOIN sumsub_credentials c ON c.id = b.credential_id
      WHERE b.workspace_id = $1 AND c.is_active = true`,
    [workspaceId]
  );
  return result.rows[0] ? toResolved(result.rows[0]) : null;
}

/** 列出全部绑定（workspaceId -> 凭证概要），供 Workspace 管理面板展示 */
async function listWorkspaceBindings() {
  if (!dbClient.isConfigured()) return {};
  const result = await dbClient.query(
    `SELECT b.workspace_id, c.id AS credential_id, c.client_id, c.env, c.label, c.is_active
       FROM fireblocks_workspace_sumsub_bindings b
       JOIN sumsub_credentials c ON c.id = b.credential_id`
  );
  const map = {};
  for (const row of result.rows) {
    // 绑定的凭证已停用时不展示为"生效中"——resolveForWorkspace() 同样按 is_active 过滤，
    // 停用后自动化流程会退回系统默认凭证，这里的展示需要跟实际生效状态保持一致
    // Don't show as "in effect" when the bound credential has been deactivated —
    // resolveForWorkspace() filters by is_active the same way, so once deactivated the automated
    // flow falls back to the system default credential; the display here must match that actual state
    if (!row.is_active) continue;
    map[row.workspace_id] = {
      credentialId: row.credential_id,
      clientId: row.client_id,
      env: row.env,
      label: row.label,
    };
  }
  return map;
}

/** 绑定/更新某个 workspaceId 使用的 Sumsub 凭证；credentialId 必须是已存在且启用的凭证 */
async function bindWorkspace(workspaceId, credentialId) {
  if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法保存绑定');
  const cred = await getById(credentialId);
  if (!cred || !cred.is_active) throw new Error(`凭证 id=${credentialId} 不存在或已停用`);

  await dbClient.query(
    `INSERT INTO fireblocks_workspace_sumsub_bindings (workspace_id, credential_id, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (workspace_id) DO UPDATE SET credential_id = EXCLUDED.credential_id, updated_at = NOW()`,
    [workspaceId, credentialId]
  );
  invalidateCache();
  return { workspaceId, credentialId };
}

/** 解除某个 workspaceId 的 Sumsub 凭证绑定——由 Fireblocks workspace 删除路由在移除凭证后
 *  一并调用，避免遗留一条指向已删除 workspace 的绑定（下次复用同一个 workspaceId 时会
 *  意外继承这条旧绑定，而不是从未绑定状态开始）。数据库不可用时静默跳过，不抛出。 */
/** Unbinds the Sumsub credential binding for a workspaceId — called by the Fireblocks
 *  workspace-deletion route right after removing the credentials, avoiding a leftover binding that
 *  points at a now-deleted workspace (if the same workspaceId is reused later, it would otherwise
 *  unexpectedly inherit this stale binding instead of starting unbound). Silently skipped when the
 *  database is unavailable, never throws. */
async function unbindWorkspace(workspaceId) {
  if (!dbClient.isConfigured() || !workspaceId) return;
  await dbClient.query(`DELETE FROM fireblocks_workspace_sumsub_bindings WHERE workspace_id = $1`, [workspaceId]);
  invalidateCache();
}

module.exports = {
  list,
  getById,
  create,
  update,
  remove,
  resolveForClientEnv,
  resolveById,
  getDefault,
  resolveForWorkspace,
  listWorkspaceBindings,
  bindWorkspace,
  unbindWorkspace,
};
