'use strict';
/**
 * Fireblocks 多 Workspace 凭证管理（供 travel-rule.html 前端 Workspace 面板调用）。
 * Fireblocks multi-workspace credential management (used by the Workspace panel in travel-rule.html).
 *
 * 新增 workspace 时：
 * When adding a workspace:
 *   1. 把私钥 PEM 文本写入 auth/ 目录下的独立文件
 *      Write the private key PEM text to its own file under auth/
 *   2. 立即更新 config.fireblocks.workspaces（同一进程内马上生效，无需重启）
 *      Immediately update config.fireblocks.workspaces (takes effect within the same process, no restart needed)
 *   3. 落盘到 config/fireblocks-workspaces.json，供下次启动自动加载
 *      Persist to config/fireblocks-workspaces.json, for automatic loading on next startup
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');

const PROJECT_ROOT = path.join(__dirname, '..', '..');
const CONFIG_PATH = process.env.FIREBLOCKS_WORKSPACES_CONFIG
                     || path.join(PROJECT_ROOT, 'config', 'fireblocks-workspaces.json');
const AUTH_DIR = path.join(PROJECT_ROOT, 'auth');

function maskApiKey(key) {
  if (!key) return null;
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

function sanitizeId(id) {
  return String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** 列出所有已配置的 workspace（含顶层默认凭证，标记 isDefault），供前端表格渲染 + 判断某 webhook 的 workspaceId 是否已知 */
/** Lists all configured workspaces (including the top-level default credentials, flagged isDefault) — for the frontend table and for checking whether a webhook's workspaceId is known */
function list() {
  const items = [];
  if (config.fireblocks.apiKey) {
    items.push({
      id              : '(default)',
      label           : '默认 / 单 Workspace 凭证',
      apiKeyMasked    : maskApiKey(config.fireblocks.apiKey),
      secretConfigured: fs.existsSync(config.fireblocks.secretKeyPath),
      secretKeyFile   : path.basename(config.fireblocks.secretKeyPath),
      isDefault       : true,
    });
  }
  for (const [id, ws] of Object.entries(config.fireblocks.workspaces || {})) {
    items.push({
      id,
      label           : ws.label || id,
      apiKeyMasked    : maskApiKey(ws.apiKey),
      secretConfigured: fs.existsSync(ws.secretKeyPath),
      // 文件名已包含 workspaceId（见 add() 中的 fireblocks_secret_<sanitizeId(id)>.key），
      // 前端据此可直接核对"这个 workspace 用的是哪个私钥文件"
      // The filename already embeds the workspaceId (see fireblocks_secret_<sanitizeId(id)>.key in
      // add() below) — the frontend can use this to directly confirm which private key file backs
      // which workspace
      secretKeyFile   : path.basename(ws.secretKeyPath),
      isDefault       : false,
    });
  }
  return items;
}

/** 新增/覆盖一个 workspace 的凭证 */
/** Adds/overwrites the credentials for one workspace */
function add({ id, label, apiKey, secretKeyPem }) {
  if (!id)      throw new Error('workspaceId is required');
  if (!apiKey)  throw new Error('apiKey is required');
  if (!secretKeyPem || !secretKeyPem.includes('PRIVATE KEY')) {
    throw new Error('secretKeyPem 不是有效的 PEM 私钥内容（应包含 "PRIVATE KEY" 头部）');
  }

  if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
  const secretKeyPath = path.join(AUTH_DIR, `fireblocks_secret_${sanitizeId(id)}.key`);
  fs.writeFileSync(secretKeyPath, secretKeyPem, { mode: 0o600 });

  const entry = { label: label || id, apiKey, secretKeyPath, apiUrl: 'https://api.fireblocks.io' };

  // 立即在内存中生效：config.fireblocks.workspaces 是所有模块共享的同一个对象引用
  // Takes effect immediately in memory: config.fireblocks.workspaces is the same object reference shared by all modules
  config.fireblocks.workspaces[id] = entry;

  // 落盘持久化，供下次启动自动加载（secretKeyPath 存相对路径，便于迁移部署目录）
  // Persist to disk for automatic loading on next startup (secretKeyPath is stored as a relative path, to survive moving the deploy directory)
  let raw = { workspaces: [] };
  if (fs.existsSync(CONFIG_PATH)) {
    try { raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { raw = { workspaces: [] }; }
  }
  const persistedList = Array.isArray(raw) ? raw : (raw.workspaces || []);
  const relSecretPath = path.relative(PROJECT_ROOT, secretKeyPath);
  const idx = persistedList.findIndex((w) => w.id === id);
  const persisted = { id, label: entry.label, apiKey, secretKeyPath: relSecretPath };
  if (idx >= 0) persistedList[idx] = persisted; else persistedList.push(persisted);

  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ workspaces: persistedList }, null, 2));

  return { id, label: entry.label, apiKeyMasked: maskApiKey(apiKey), secretConfigured: true, isDefault: false };
}

/**
 * 删除一个 workspace 的凭证：从内存 config、持久化 JSON 文件、私钥文件三处一并移除。
 * 顶层"默认/单 workspace"凭证（id='(default)'）不是这套动态多 workspace 机制管理的对象，
 * 本身就不在 config.fireblocks.workspaces 里，禁止在此删除（要移除只能改 .env）。
 *
 * 其它数据表（fireblocks_vault_addresses / fireblocks_whitelisted_addresses 地址缓存、
 * fireblocks_workspace_sumsub_bindings 凭证绑定、travel_rule_company_clients.fireblocks_workspace_id）
 * 里的 workspaceId 只是松散字符串引用、没有数据库外键约束（workspaceId 的定义源头就是这份
 * JSON 配置，不是数据库表，见这些表的建表注释），删除这里的凭证后那些引用会变成"指向一个已不存在
 * 凭证的 workspaceId"——不会报错，只是该 workspace 的实时 API 调用会失效、退回中间表缓存或系统
 * 默认凭证的既有兜底路径（与之前从未配置过这个 workspace 时的行为一致）。本函数不去扫描/清理
 * 这些引用，删除操作本身极其轻量（纯文件系统 + 内存操作，不查数据库）。
 *
 * Deletes a workspace's credentials: removed from the in-memory config, the persisted JSON file,
 * and the private key file, all at once. The top-level "default/single workspace" credentials
 * (id='(default)') aren't managed by this dynamic multi-workspace mechanism — they're not even
 * present in config.fireblocks.workspaces — deleting them here is disallowed (removing them
 * requires editing .env instead).
 *
 * Other tables (the fireblocks_vault_addresses / fireblocks_whitelisted_addresses address caches,
 * fireblocks_workspace_sumsub_bindings credential bindings,
 * travel_rule_company_clients.fireblocks_workspace_id) only hold workspaceId as a loose string
 * reference with no database foreign key (workspaceId's source of truth is this JSON config, not a
 * database table — see the table-creation comments on those tables) — after deleting the
 * credentials here, those references become "pointing at a workspaceId whose credentials no longer
 * exist": not an error, just that workspace's live API calls stop working and fall back to the
 * existing intermediate-table-cache/system-default paths (identical to the behavior before this
 * workspace was ever configured). This function does not scan/clean up those references — deletion
 * itself stays deliberately lightweight (pure filesystem + in-memory operations, no database query).
 */
function remove(id) {
  if (!id || id === '(default)') throw new Error('cannot delete the default/single-workspace credentials');
  const entry = config.fireblocks.workspaces[id];
  if (!entry) throw new Error(`workspace not found: ${id}`);

  delete config.fireblocks.workspaces[id];

  if (entry.secretKeyPath && fs.existsSync(entry.secretKeyPath)) {
    try { fs.unlinkSync(entry.secretKeyPath); } catch (e) { console.warn(`[Workspace] 删除私钥文件失败 (${entry.secretKeyPath}):`, e.message); }
  }

  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      const persistedList = Array.isArray(raw) ? raw : (raw.workspaces || []);
      const next = persistedList.filter((w) => w.id !== id);
      fs.writeFileSync(CONFIG_PATH, JSON.stringify({ workspaces: next }, null, 2));
    } catch (e) {
      console.warn(`[Workspace] 更新持久化配置文件失败:`, e.message);
    }
  }

  return { id, deleted: true };
}

/** 只改 label，不动凭证本身（apiKey/私钥不变）——凭证轮换必须走 add()，因为私钥文本本身不落库、
 *  无法在只改名字时"保留原值" */
/** Renames only the label, leaving the credentials themselves untouched (apiKey/private key
 *  unchanged) — rotating credentials must go through add(), since the raw private key text is
 *  never persisted in a form that could be "kept as-is" while only the label changes */
function updateLabel(id, label) {
  if (!id || id === '(default)') throw new Error('cannot rename the default/single-workspace credentials');
  const entry = config.fireblocks.workspaces[id];
  if (!entry) throw new Error(`workspace not found: ${id}`);
  if (!label) throw new Error('label is required');

  entry.label = label;

  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      const persistedList = Array.isArray(raw) ? raw : (raw.workspaces || []);
      const idx = persistedList.findIndex((w) => w.id === id);
      if (idx >= 0) {
        persistedList[idx].label = label;
        fs.writeFileSync(CONFIG_PATH, JSON.stringify({ workspaces: persistedList }, null, 2));
      }
    } catch (e) {
      console.warn(`[Workspace] 更新持久化配置文件失败:`, e.message);
    }
  }

  return { id, label, apiKeyMasked: maskApiKey(entry.apiKey), secretConfigured: true, isDefault: false };
}

module.exports = { list, add, remove, updateLabel };
