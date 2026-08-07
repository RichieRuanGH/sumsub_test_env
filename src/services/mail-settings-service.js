'use strict';
/**
 * 邮件发送模式运行时开关（app_mail_settings 单行表）：'mailtrap'（测试，见 notification-service.js
 * 头部注释）| 'real'（真实投递到 toEmail）。供 Travel Rule 页面顶部"📧 邮件模式"切换按钮读写，
 * notification-service.js 每次发信前读取当前模式决定用哪一组 SMTP 凭证。
 *
 * Runtime toggle for the email send mode ('mailtrap' | 'real', see the header comment on
 * notification-service.js), backed by the single-row app_mail_settings table. Read/written by the
 * "Email Mode" toggle at the top of the Travel Rule page; notification-service.js reads the current
 * mode before every send to decide which set of SMTP credentials to use.
 *
 * 数据库未配置/查询失败时一律回退默认值 'mailtrap'——这是唯一"绝不会误发到真实客户邮箱"的安全
 * 默认值，与 app_mail_settings 建表脚本里种子行的默认值保持一致。
 * Falls back to the default 'mailtrap' whenever the database is unavailable/a query fails — the
 * only safe default that can never accidentally misfire to a real customer inbox, consistent with
 * the seed row's default in the app_mail_settings migration.
 */
const dbClient = require('./db-client');

const VALID_MODES = ['mailtrap', 'real'];
const DEFAULT_MODE = 'mailtrap';

// 内存缓存，写操作后失效——同一进程内高频发信不必每次都查库
// In-memory cache, invalidated on write — avoids a DB round trip on every single send within the same process
let cachedMode = null;

async function getMode() {
  if (cachedMode) return cachedMode;
  if (!dbClient.isConfigured()) return DEFAULT_MODE;
  try {
    const result = await dbClient.query(`SELECT mode FROM app_mail_settings WHERE id = 1`);
    cachedMode = VALID_MODES.includes(result.rows[0]?.mode) ? result.rows[0].mode : DEFAULT_MODE;
    return cachedMode;
  } catch (e) {
    console.warn('[Mail Settings] 查询失败，回退默认模式 mailtrap:', e.message);
    return DEFAULT_MODE;
  }
}

async function setMode(mode) {
  if (!VALID_MODES.includes(mode)) throw new Error(`mode 必须是 ${VALID_MODES.join(' 或 ')}，收到 "${mode}"`);
  if (!dbClient.isConfigured()) throw new Error('数据库未配置，无法保存邮件模式设置');
  await dbClient.query(
    `INSERT INTO app_mail_settings (id, mode, updated_at) VALUES (1, $1, NOW())
     ON CONFLICT (id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = NOW()`,
    [mode]
  );
  cachedMode = mode;
  console.log(`[Mail Settings] 邮件模式已切换为 "${mode}"`);
  return mode;
}

module.exports = { getMode, setMode, VALID_MODES };
