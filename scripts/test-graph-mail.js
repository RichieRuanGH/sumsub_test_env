'use strict';
/**
 * 一次性 Graph 发信自测脚本（不进项目、可随时删）。
 * 直接复用 modules 里真正的 GraphMailTransport，读 .env 的 4 个 GRAPH_* 值，
 * 拿 token + 发一封测试邮件，验证 Azure 侧（App 凭证 / Mail.Send 同意 / 发件邮箱）是否全对。
 *
 * 用法：
 *   node scripts/test-graph-mail.js               # 发给 GRAPH_SENDER_MAILBOX 自己
 *   node scripts/test-graph-mail.js someone@x.com # 发给指定收件人
 */
const fs = require('fs');
const path = require('path');
const { GraphMailTransport } = require('../modules/src/notification/graph-mail-transport');

// 极简 .env 解析（不引 dotenv 依赖）
function loadEnv(file) {
  const out = {};
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

(async () => {
  const env = loadEnv(path.join(__dirname, '..', '.env'));
  const cfg = {
    tenantId: env.GRAPH_TENANT_ID,
    clientId: env.GRAPH_CLIENT_ID,
    clientSecret: env.GRAPH_CLIENT_SECRET,
    senderMailbox: env.GRAPH_SENDER_MAILBOX,
  };

  console.log('== Graph 配置检查 ==');
  console.log('tenantId      :', cfg.tenantId);
  console.log('clientId      :', cfg.clientId);
  console.log('clientSecret  :', cfg.clientSecret ? `已设置(${cfg.clientSecret.length} 字符)` : '(空)');
  console.log('senderMailbox :', cfg.senderMailbox);

  const transport = new GraphMailTransport(cfg);
  if (!transport.isConfigured()) {
    console.error('\n[FAIL] 4 个值没填全，isConfigured() = false。检查 .env 的 GRAPH_* 是否都有值。');
    process.exit(1);
  }

  const to = process.argv[2] || cfg.senderMailbox;
  console.log(`\n收件人: ${to}\n正在拿 token + 发信...\n`);

  try {
    const result = await transport.sendMail({
      to,
      subject: '[Graph Test] Travel Rule 邮件发送自测',
      html: '<h2>✅ Graph 发信成功</h2><p>这封邮件由 Microsoft Graph API（app-only client credentials）发出，说明 Azure App 凭证、Mail.Send 管理员同意、发件邮箱都配置正确。</p>',
    });
    console.log('[OK] 发信调用成功，Graph 返回:', result);
    console.log('\n去收件人邮箱确认是否收到即可。');
  } catch (e) {
    console.error('[FAIL] 发信失败:');
    console.error('  message:', e.message);
    if (e.response) {
      console.error('  HTTP status:', e.response.status);
      console.error('  body      :', JSON.stringify(e.response.data, null, 2));
    }
    process.exit(1);
  }
})();
