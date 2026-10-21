'use strict';
/**
 * 登录账号管理（app_users 表）。不做自助注册——账号由管理员通过 scripts/create-admin-user.js
 * 一次性创建，本文件只负责账号的存取 + 密码校验。
 *
 * 密码用 bcryptjs 单向哈希存储（password_hash 列），明文密码从不落库、也不出现在任何日志里——
 * 这跟 credential-crypto.js 的 AES-256-GCM 是两回事：那个是"需要能解密回明文"的 Sumsub API
 * 密钥存储，这里是"永远不需要解密、只需要验证"的密码存储，bcrypt 才是正确工具。
 *
 * User account management (app_users table). No self-registration — accounts are created one at a
 * time by an admin via scripts/create-admin-user.js; this file only handles account storage +
 * password verification.
 *
 * Passwords are stored as a one-way bcryptjs hash (password_hash column); the plaintext password
 * is never persisted or logged anywhere — this is a different concern from credential-crypto.js's
 * AES-256-GCM: that one stores Sumsub API secrets that must be decryptable back to plaintext, while
 * passwords here only ever need verification, never decryption — bcrypt is the correct tool for
 * that.
 */
const bcrypt = require('bcryptjs');
const dbClient = require('./db-client');

const SALT_ROUNDS = 10;

// 角色：'admin' 全部页面；'counterparty_only' 只能访问「已录入对手方管理」页（由 auth-middleware.js 强制）
// Roles: 'admin' = every page; 'counterparty_only' = only the "Entered Counterparties" page (enforced by auth-middleware.js)
const ROLES = ['admin', 'counterparty_only'];

/** 按用户名查账号（含 password_hash，仅供内部校验用；对外接口不应该把这个字段透出去） */
/** Looks up an account by username (includes password_hash, for internal verification only — external-facing responses must never leak this field) */
async function findByUsername(username) {
  if (!dbClient.isConfigured() || !username) return null;
  const result = await dbClient.query(`SELECT * FROM app_users WHERE username = $1`, [username]);
  return result.rows[0] || null;
}

async function getById(id) {
  if (!dbClient.isConfigured() || !id) return null;
  const result = await dbClient.query(`SELECT * FROM app_users WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

/** 创建账号——用于 scripts/create-admin-user.js。用户名已存在时抛错，不做静默覆盖。 */
/** Creates an account — used by scripts/create-admin-user.js. Throws if the username already exists; never silently overwrites. */
async function createUser({ username, password, displayName, role = 'admin' }) {
  if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法创建账号');
  if (!username || !password) throw new Error('username 和 password 均为必填');
  if (!ROLES.includes(role)) throw new Error(`role 必须是 ${ROLES.join(' 或 ')}，收到 "${role}"`);

  const existing = await findByUsername(username);
  if (existing) throw new Error(`账号已存在: ${username}`);

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const result = await dbClient.query(
    `INSERT INTO app_users (username, password_hash, display_name, role) VALUES ($1, $2, $3, $4)
     RETURNING id, username, display_name, role, status, created_at`,
    [username, passwordHash, displayName || null, role]
  );
  return result.rows[0];
}

/**
 * 校验用户名+密码，成功则更新 last_login_at 并返回不含 password_hash 的账号信息，失败返回 null。
 * 账号被禁用（status !== 'active'）时同样返回 null，不区分"密码错"和"账号被禁"两种失败原因
 * ——避免给攻击者提供账号是否存在/是否被禁用的探测信息。
 *
 * Verifies username+password; on success updates last_login_at and returns the account info
 * (without password_hash), otherwise returns null. A disabled account (status !== 'active') also
 * returns null — the two failure reasons ("wrong password" vs "account disabled") are
 * indistinguishable on purpose, avoiding leaking account-existence/disabled-status information to
 * an attacker.
 */
async function verifyPassword(username, password) {
  const user = await findByUsername(username);
  if (!user || user.status !== 'active') return null;

  const ok = await bcrypt.compare(String(password || ''), user.password_hash);
  if (!ok) return null;

  await dbClient.query(`UPDATE app_users SET last_login_at = NOW() WHERE id = $1`, [user.id]);
  return { id: user.id, username: user.username, displayName: user.display_name, role: user.role || 'admin' };
}

async function listUsers() {
  if (!dbClient.isConfigured()) return [];
  const result = await dbClient.query(
    `SELECT id, username, display_name, role, status, created_at, last_login_at FROM app_users ORDER BY id`
  );
  return result.rows;
}

async function setStatus(id, status) {
  if (!['active', 'disabled'].includes(status)) throw new Error(`status 必须是 active 或 disabled，收到 "${status}"`);
  if (!dbClient.isConfigured()) throw new Error('数据库未配置');
  await dbClient.query(`UPDATE app_users SET status = $1 WHERE id = $2`, [status, id]);
}

async function changePassword(id, newPassword) {
  if (!newPassword) throw new Error('newPassword 为必填');
  if (!dbClient.isConfigured()) throw new Error('数据库未配置');
  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await dbClient.query(`UPDATE app_users SET password_hash = $1 WHERE id = $2`, [passwordHash, id]);
}

module.exports = { ROLES, findByUsername, getById, createUser, verifyPassword, listUsers, setStatus, changePassword };
