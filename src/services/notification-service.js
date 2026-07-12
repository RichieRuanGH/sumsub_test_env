'use strict';
/**
 * 邮件通知服务。
 * Email notification service.
 *
 * 两个历史上独立演化的邮件发送函数在此共享同一个 mailer 单例，
 * Two historically independently-evolved email-sending functions share the same mailer singleton here,
 * 但各自的模板/文案保持原样（不做合并），避免改变任一调用方现有的邮件输出：
 * but each keeps its own template/copy as-is (not merged), to avoid changing either caller's existing email output:
 *   - sendOutboundManualEmail：原 tr.js 的 sendSDKEmail，供 /api/tr/init/out 手动测试路由使用
 *   - sendOutboundManualEmail: originally tr.js's sendSDKEmail, used by the /api/tr/init/out manual test route
 *   - sendTransactionEmail：  原 fireblocks.js 的 sendTREmail，供 Fireblocks Webhook 驱动的
 *   - sendTransactionEmail:   originally fireblocks.js's sendTREmail, used by the Fireblocks-Webhook-driven
 *                             出金/入金真实流程使用（含入金无 SDK 链接的纯通知场景）
 *                             real outbound/inbound flow (including the plain-notification case for inbound with no SDK link)
 */
const nodemailer = require('nodemailer');
const config      = require('../config');

let _mailer;
function getMailer() {
  if (!_mailer) {
    _mailer = nodemailer.createTransport({
      host: config.mail.host,
      port: config.mail.port,
      auth: { user: config.mail.user, pass: config.mail.pass },
    });
  }
  return _mailer;
}

// ════════════════════════════════════════════════════════
// sendOutboundManualEmail（原 tr.js: buildSDKEmailHtml + sendSDKEmail）
// sendOutboundManualEmail (originally tr.js: buildSDKEmailHtml + sendSDKEmail)
// ════════════════════════════════════════════════════════
function buildSDKEmailHtml({ toName, sdkUrl, amount, currencyCode, direction, fromWallet, toWallet, txnId }) {
  const isOut    = direction !== 'in';
  const dirLabel = isOut ? '出金' : '入金';
  const dirColor = isOut ? '#f59e0b' : '#10b981';
  const headerBg = isOut
    ? 'linear-gradient(135deg,#1a1a2e,#16213e)'
    : 'linear-gradient(135deg,#10b981,#059669)';

  return `<!DOCTYPE html>
<html lang="zh">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background:${headerBg};padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">⛓️ Travel Rule ${dirLabel}确认</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">请在链接过期前完成信息确认</p>
  </td></tr>
  <tr><td style="padding:32px">
    <p style="color:#374151;font-size:15px;margin:0 0 12px">您好${toName ? `，${toName}` : ''}，</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      我们检测到您有一笔 <strong>${dirLabel}</strong> 交易，根据 Travel Rule 合规要求，需要您完成信息确认。
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"
      style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;margin-bottom:24px">
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%">交易金额</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e;font-weight:700">${amount} ${currencyCode}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">方向</td>
        <td style="padding:10px 16px;font-size:14px;color:${dirColor};font-weight:600;border-top:1px solid #e5e7eb">
          ${isOut ? '🔼' : '🔽'} ${dirLabel}
        </td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">发送钱包</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${fromWallet || '-'}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">接收钱包</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${toWallet || '-'}</td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">交易 ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb">${txnId || '-'}</td>
      </tr>
    </table>
    <table width="100%" cellpadding="0" cellspacing="0">
      <tr><td align="center" style="padding-bottom:24px">
        <a href="${sdkUrl}"
          style="display:inline-block;background:#4f6ef7;color:#fff;padding:14px 36px;
                 border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">
          点击完成 Travel Rule 确认 →
        </a>
      </td></tr>
    </table>
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      此链接将在 <strong>${Math.round(config.sumsub.sdkTtlSecs / 3600)} 小时</strong>后过期 · 如有疑问请联系客服
    </p>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">此邮件由系统自动发送，请勿直接回复</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

async function sendOutboundManualEmail({ toEmail, toName, sdkToken, amount, currencyCode, direction = 'out', fromWallet, toWallet, txnId }) {
  if (!config.mail.user || !config.mail.pass) {
    console.warn('[Notify] 邮件未配置，跳过发送');
    return null;
  }
  const dirLabel = direction === 'in' ? '入金' : '出金';
  const sdkUrl   = `${config.app.baseUrl}/travel-rule.html`
                 + `?token=${encodeURIComponent(sdkToken)}&direction=${direction}`;
  const greeting = toName ? `您好，${toName}，` : '您好，';

  const html = buildSDKEmailHtml({ toName, sdkUrl, amount, currencyCode, direction, fromWallet, toWallet, txnId });
  const text = [
    greeting,
    '',
    `请点击以下链接完成 Travel Rule ${dirLabel}信息确认：`,
    sdkUrl,
    '',
    `交易金额：${amount} ${currencyCode}`,
    `方向：${dirLabel}`,
    `发送钱包：${fromWallet || '-'}`,
    `接收钱包：${toWallet   || '-'}`,
    `交易 ID：${txnId       || '-'}`,
    '',
    `链接将在 ${Math.round(config.sumsub.sdkTtlSecs / 3600)} 小时后过期。`,
  ].join('\n');

  const info = await getMailer().sendMail({
    from   : `"${config.mail.fromName}" <${config.mail.fromAddress}>`,
    to     : toName ? `"${toName}" <${toEmail}>` : toEmail,
    subject: '【Travel Rule】请完成出金交易信息确认',
    html,
    text,
  });
  console.log(`[Notify] 邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
  return { messageId: info.messageId, sdkUrl };
}

// ════════════════════════════════════════════════════════
// sendTransactionEmail（原 fireblocks.js: buildEmailHtml + sendTREmail）
// sendTransactionEmail (originally fireblocks.js: buildEmailHtml + sendTREmail)
// ════════════════════════════════════════════════════════
function buildTransactionEmailHtml({ dirLabel, isOut, sdkUrl, amount, currencyCode, fromWallet, toWallet, txnId, toName }) {
  const color    = isOut ? '#f59e0b' : '#10b981';
  const headerBg = isOut
    ? 'linear-gradient(135deg,#1a1a2e,#16213e)'
    : 'linear-gradient(135deg,#10b981,#059669)';
  const btnColor = isOut ? '#4f6ef7' : '#10b981';

  const actionSection = sdkUrl
    ? `<table width="100%" cellpadding="0" cellspacing="0">
        <tr><td align="center" style="padding-bottom:24px">
          <a href="${sdkUrl}"
            style="display:inline-block;background:${btnColor};color:#fff;padding:14px 36px;
                   border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">
            点击完成 Travel Rule 确认 →
          </a>
        </td></tr>
      </table>`
    : `<p style="text-align:center;color:#6b7280;font-size:13px;padding:12px 0;border:1px dashed #e5e7eb;border-radius:8px">
        此邮件为入金交易通知，如需完成 Travel Rule 确认，请联系客服或等待进一步指示。
      </p>`;

  return `<!DOCTYPE html>
<html lang="zh">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background:${headerBg};padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">⛓️ Travel Rule ${dirLabel}${sdkUrl ? '确认' : '通知'}</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">${sdkUrl ? '请在链接过期前完成信息确认' : '系统自动发送的交易通知'}</p>
  </td></tr>
  <tr><td style="padding:32px">
    <p style="color:#374151;font-size:15px;margin:0 0 12px">您好${toName ? `，${toName}` : ''}，</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      我们检测到您有一笔 <strong>${dirLabel}</strong> 交易，根据 Travel Rule 合规要求，${sdkUrl ? '需要您完成信息确认。' : '系统已记录此交易信息。'}
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"
      style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;margin-bottom:24px">
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%">交易金额</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e;font-weight:700">${amount} ${currencyCode}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">方向</td>
        <td style="padding:10px 16px;font-size:14px;color:${color};font-weight:600;border-top:1px solid #e5e7eb">
          ${isOut ? '🔼' : '🔽'} ${dirLabel}
        </td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">发送钱包</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${fromWallet || '-'}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">接收钱包</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${toWallet || '-'}</td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">交易 ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb">${txnId || '-'}</td>
      </tr>
    </table>
    ${actionSection}
    ${sdkUrl ? `<p style="color:#9ca3af;font-size:12px;text-align:center;margin:8px 0 0">
      此链接将在 <strong>${Math.round(config.sumsub.sdkTtlSecs / 3600)} 小时</strong>后过期 · 如有疑问请联系客服
    </p>` : ''}
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">此邮件由系统自动发送，请勿直接回复</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

async function sendTransactionEmail({ toEmail, toName, sdkToken, txnInfo }) {
  if (!config.mail.user || !config.mail.pass) {
    console.warn('[Notify] 邮件未配置，跳过发送');
    return null;
  }

  const isOut    = txnInfo.direction !== 'in';
  const dirLabel = isOut ? '出金' : '入金';
  const sdkUrl   = sdkToken
    ? `${config.app.baseUrl}/travel-rule.html?token=${encodeURIComponent(sdkToken)}&direction=${isOut ? 'out' : 'in'}`
    : null;

  const html = buildTransactionEmailHtml({
    dirLabel, isOut, sdkUrl, toName,
    amount      : txnInfo.amount,
    currencyCode: txnInfo.currencyCode,
    fromWallet  : txnInfo.fromWallet,
    toWallet    : txnInfo.toWallet,
    txnId       : txnInfo.txnId,
  });

  const text = [
    `您好${toName ? `，${toName}` : ''}，`,
    '',
    sdkUrl
      ? `请点击以下链接完成 Travel Rule ${dirLabel}信息确认：\n${sdkUrl}`
      : `我们检测到您有一笔${dirLabel}交易，系统已记录此交易信息。`,
    '',
    `金额：${txnInfo.amount} ${txnInfo.currencyCode}  |  方向：${dirLabel}`,
    `发送钱包：${txnInfo.fromWallet || '-'}`,
    `接收钱包：${txnInfo.toWallet   || '-'}`,
    txnInfo.txnId ? `交易 ID：${txnInfo.txnId}` : '',
  ].filter(Boolean).join('\n');

  const info = await getMailer().sendMail({
    from   : `"${config.mail.fromName}" <${config.mail.fromAddress}>`,
    to     : toName ? `"${toName}" <${toEmail}>` : toEmail,
    subject: `【Travel Rule】${dirLabel}交易${sdkUrl ? '确认' : '通知'}`,
    html,
    text,
  });

  console.log(`[Notify] 邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
  return info;
}

module.exports = {
  sendOutboundManualEmail,
  sendTransactionEmail,
};
