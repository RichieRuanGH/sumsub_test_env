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

module.exports = { list, add };
