'use strict';
/**
 * Travel Rule 邮件通知服务(nodemailer 封装)。
 * Travel Rule email notification service (nodemailer wrapper).
 *
 * 两个历史上独立演化的邮件发送方法共享同一个 mailer 单例,但各自的模板/文案保持独立。
 * Two independently-evolved send methods share one mailer instance, but keep separate templates.
 */
const nodemailer = require('nodemailer');

class NotificationService {
  /**
   * @param {object} config
   * @param {string} config.host
   * @param {number} config.port
   * @param {string} config.user
   * @param {string} config.pass
   * @param {string} [config.fromName]
   * @param {string} [config.fromAddress]
   * @param {string} config.appBaseUrl   - 用于拼接 WebSDK 确认链接
   * @param {number} [config.sdkTtlSecs] - 用于邮件文案里的"链接将在 N 小时后过期"
   */
  constructor(config = {}) {
    this.config = config;
    this._mailer = null;
  }

  getMailer() {
    if (!this._mailer) {
      this._mailer = nodemailer.createTransport({
        host: this.config.host,
        port: this.config.port,
        auth: { user: this.config.user, pass: this.config.pass },
      });
    }
    return this._mailer;
  }

  isConfigured() {
    return !!(this.config.user && this.config.pass);
  }

  buildSDKEmailHtml({ toName, sdkUrl, amount, currencyCode, direction, fromWallet, toWallet, txnId }) {
    const isOut = direction !== 'in';
    const dirLabel = isOut ? '出金' : '入金';
    const dirColor = isOut ? '#f59e0b' : '#10b981';
    const headerBg = isOut
      ? 'linear-gradient(135deg,#1a1a2e,#16213e)'
      : 'linear-gradient(135deg,#10b981,#059669)';
    const ttlHours = Math.round((this.config.sdkTtlSecs || 3600) / 3600);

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
    <p style="color:#374151;font-size:15px;margin:0 0 12px">您好${toName ? `,${toName}` : ''},</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      我们检测到您有一笔 <strong>${dirLabel}</strong> 交易,根据 Travel Rule 合规要求,需要您完成信息确认。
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
      此链接将在 <strong>${ttlHours} 小时</strong>后过期 · 如有疑问请联系客服
    </p>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">此邮件由系统自动发送,请勿直接回复</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  }

  async sendOutboundManualEmail({ toEmail, toName, sdkToken, amount, currencyCode, direction = 'out', fromWallet, toWallet, txnId }) {
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const dirLabel = direction === 'in' ? '入金' : '出金';
    const sdkUrl = `${this.config.appBaseUrl}/travel-rule.html`
      + `?token=${encodeURIComponent(sdkToken)}&direction=${direction}`;
    const greeting = toName ? `您好,${toName},` : '您好,';
    const ttlHours = Math.round((this.config.sdkTtlSecs || 3600) / 3600);

    const html = this.buildSDKEmailHtml({ toName, sdkUrl, amount, currencyCode, direction, fromWallet, toWallet, txnId });
    const text = [
      greeting,
      '',
      `请点击以下链接完成 Travel Rule ${dirLabel}信息确认:`,
      sdkUrl,
      '',
      `交易金额:${amount} ${currencyCode}`,
      `方向:${dirLabel}`,
      `发送钱包:${fromWallet || '-'}`,
      `接收钱包:${toWallet || '-'}`,
      `交易 ID:${txnId || '-'}`,
      '',
      `链接将在 ${ttlHours} 小时后过期。`,
    ].join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: toName ? `"${toName}" <${toEmail}>` : toEmail,
      subject: '【Travel Rule】请完成出金交易信息确认',
      html,
      text,
    });
    console.log(`[NotificationModule] 邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return { messageId: info.messageId, sdkUrl };
  }

  /**
   * 通用交易邮件模板,供 sendTransactionEmail(TR 确认)和 sendWalletVerificationEmail(Unhosted Wallet
   * 所有权验证)共用同一套 HTML 结构(标题/文案/按钮文案均可覆盖),避免为后者重复整个模板。
   * Generic transaction email template, shared by sendTransactionEmail (TR confirmation) and
   * sendWalletVerificationEmail (Unhosted Wallet ownership verification) — the same HTML
   * structure with overridable title/copy/button text, avoiding a full template duplication for
   * the latter.
   */
  buildTransactionEmailHtml({ dirLabel, isOut, sdkUrl, amount, currencyCode, fromWallet, toWallet, txnId, toName, headerTitle, headerSubtitle, introText, buttonText }) {
    const color = isOut ? '#f59e0b' : '#10b981';
    const headerBg = isOut
      ? 'linear-gradient(135deg,#1a1a2e,#16213e)'
      : 'linear-gradient(135deg,#10b981,#059669)';
    const btnColor = isOut ? '#4f6ef7' : '#10b981';
    const ttlHours = Math.round((this.config.sdkTtlSecs || 3600) / 3600);

    const actionSection = sdkUrl
      ? `<table width="100%" cellpadding="0" cellspacing="0">
          <tr><td align="center" style="padding-bottom:24px">
            <a href="${sdkUrl}"
              style="display:inline-block;background:${btnColor};color:#fff;padding:14px 36px;
                     border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">
              ${buttonText || '点击完成 Travel Rule 确认 →'}
            </a>
          </td></tr>
        </table>`
      : `<p style="text-align:center;color:#6b7280;font-size:13px;padding:12px 0;border:1px dashed #e5e7eb;border-radius:8px">
          此邮件为入金交易通知,如需完成 Travel Rule 确认,请联系客服或等待进一步指示。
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
    <h1 style="margin:0;color:#fff;font-size:1.15rem">${headerTitle || `⛓️ Travel Rule ${dirLabel}${sdkUrl ? '确认' : '通知'}`}</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">${headerSubtitle || (sdkUrl ? '请在链接过期前完成信息确认' : '系统自动发送的交易通知')}</p>
  </td></tr>
  <tr><td style="padding:32px">
    <p style="color:#374151;font-size:15px;margin:0 0 12px">您好${toName ? `,${toName}` : ''},</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      ${introText || `我们检测到您有一笔 <strong>${dirLabel}</strong> 交易,根据 Travel Rule 合规要求,${sdkUrl ? '需要您完成信息确认。' : '系统已记录此交易信息。'}`}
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
      此链接将在 <strong>${ttlHours} 小时</strong>后过期 · 如有疑问请联系客服
    </p>` : ''}
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">此邮件由系统自动发送,请勿直接回复</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  }

  async sendTransactionEmail({ toEmail, toName, sdkToken, txnInfo }) {
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }

    const isOut = txnInfo.direction !== 'in';
    const dirLabel = isOut ? '出金' : '入金';
    const sdkUrl = sdkToken
      ? `${this.config.appBaseUrl}/travel-rule.html?token=${encodeURIComponent(sdkToken)}&direction=${isOut ? 'out' : 'in'}`
      : null;

    const html = this.buildTransactionEmailHtml({
      dirLabel, isOut, sdkUrl, toName,
      amount: txnInfo.amount,
      currencyCode: txnInfo.currencyCode,
      fromWallet: txnInfo.fromWallet,
      toWallet: txnInfo.toWallet,
      txnId: txnInfo.txnId,
    });

    const text = [
      `您好${toName ? `,${toName}` : ''},`,
      '',
      sdkUrl
        ? `请点击以下链接完成 Travel Rule ${dirLabel}信息确认:\n${sdkUrl}`
        : `我们检测到您有一笔${dirLabel}交易,系统已记录此交易信息。`,
      '',
      `金额:${txnInfo.amount} ${txnInfo.currencyCode}  |  方向:${dirLabel}`,
      `发送钱包:${txnInfo.fromWallet || '-'}`,
      `接收钱包:${txnInfo.toWallet || '-'}`,
      txnInfo.txnId ? `交易 ID:${txnInfo.txnId}` : '',
    ].filter(Boolean).join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: toName ? `"${toName}" <${toEmail}>` : toEmail,
      subject: `【Travel Rule】${dirLabel}交易${sdkUrl ? '确认' : '通知'}`,
      html,
      text,
    });

    console.log(`[NotificationModule] 邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return info;
  }

  /**
   * Unhosted Wallet 钱包所有权验证邮件（出金交易受益人钱包被 Sumsub VASP Attribution 判定为
   * unhosted 时触发，见 unhosted-wallet-service.js）。复用 buildTransactionEmailHtml 的表格/按钮结构，
   * 只替换标题/文案/按钮文案 —— 不新建一套模板。sdkUrl 是 Sumsub 直接签发的外部 WebSDK 链接
   * （非本项目 travel-rule.html?token= 的内部链接），与 sendTransactionEmail 的 sdkUrl 构造方式不同，
   * 因此单独一个方法，而非往 sendTransactionEmail 里加分支。
   *
   * Unhosted Wallet ownership-verification email (triggered when Sumsub's VASP Attribution judges
   * an outbound transaction's beneficiary wallet as unhosted, see unhosted-wallet-service.js).
   * Reuses buildTransactionEmailHtml's table/button structure, only swapping the
   * title/copy/button text — no separate template is built. sdkUrl here is an external WebSDK
   * link issued directly by Sumsub (not this project's internal travel-rule.html?token= link),
   * constructed differently from sendTransactionEmail's sdkUrl — hence a separate method rather
   * than a branch inside sendTransactionEmail.
   */
  async sendWalletVerificationEmail({ toEmail, toName, sdkUrl, txnInfo = {} }) {
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const isOut = true;
    const dirLabel = '出金';

    const html = this.buildTransactionEmailHtml({
      dirLabel, isOut, sdkUrl, toName,
      amount: txnInfo.amount,
      currencyCode: txnInfo.currencyCode,
      fromWallet: txnInfo.fromWallet,
      toWallet: txnInfo.toWallet,
      txnId: txnInfo.txnId,
      headerTitle: '🔐 Unhosted Wallet 钱包所有权验证',
      headerSubtitle: '请在链接过期前完成验证，否则交易将无法继续处理',
      introText: `我们检测到您的一笔 <strong>${dirLabel}</strong> 交易的收款钱包未能自动识别归属机构（Unhosted Wallet），根据 Travel Rule 合规要求，需要您完成钱包所有权验证后交易才能继续处理。`,
      buttonText: '点击完成钱包所有权验证 →',
    });

    const text = [
      `您好${toName ? `,${toName}` : ''},`,
      '',
      `我们检测到您的一笔${dirLabel}交易的收款钱包未能自动识别归属机构（Unhosted Wallet），需要您完成钱包所有权验证后交易才能继续处理：`,
      sdkUrl,
      '',
      `金额:${txnInfo.amount} ${txnInfo.currencyCode}`,
      `接收钱包:${txnInfo.toWallet || '-'}`,
      txnInfo.txnId ? `交易 ID:${txnInfo.txnId}` : '',
    ].filter(Boolean).join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: toName ? `"${toName}" <${toEmail}>` : toEmail,
      subject: '【Travel Rule】请完成 Unhosted Wallet 钱包所有权验证',
      html,
      text,
    });
    console.log(`[NotificationModule] Unhosted Wallet 验证邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return info;
  }

  /**
   * 出金自动化流程（如全自动本公司客户→外公司客户场景）的 TR 审核结果通知邮件——
   * 纯结果告知，不含 SDK 确认链接，与 sendTransactionEmail/sendOutboundManualEmail 并列使用同一个 mailer 实例。
   * TR review outcome notification email for outbound automation flows (e.g. the fully-automated
   * our-company-client → external-company-client scenario) — a plain outcome notice, no SDK
   * confirmation link. Shares the same mailer instance as sendTransactionEmail/sendOutboundManualEmail.
   */
  async sendAutomationOutcomeEmail({ toEmail, clientName, trTxnId, outcome, txnInfo = {} }) {
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const isApproved = outcome === 'approved';
    const outcomeLabel = isApproved ? '✅ 已通过' : outcome === 'rejected' ? '❌ 已拒绝' : outcome;
    const color = isApproved ? '#10b981' : '#ef4444';

    const html = `<!DOCTYPE html>
<html lang="zh">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background:linear-gradient(135deg,#1a1a2e,#16213e);padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">⛓️ Travel Rule 出金自动化通知</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">${clientName || ''}</p>
  </td></tr>
  <tr><td style="padding:32px">
    <p style="color:#374151;font-size:15px;margin:0 0 20px">
      交易审核结果：<strong style="color:${color}">${outcomeLabel}</strong>
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"
      style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb">
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%">交易金额</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e;font-weight:700">${txnInfo.amount ?? '-'} ${txnInfo.currencyCode || ''}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">发送钱包</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${txnInfo.fromWallet || '-'}</td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">接收钱包</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${txnInfo.toWallet || '-'}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Fireblocks 交易 ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb">${txnInfo.txnId || '-'}</td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Sumsub TR 记录 ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb">${trTxnId || '-'}</td>
      </tr>
    </table>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">此邮件由系统自动发送,请勿直接回复</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

    const text = [
      `${clientName || ''}`,
      `交易审核结果：${outcomeLabel}`,
      '',
      `金额:${txnInfo.amount ?? '-'} ${txnInfo.currencyCode || ''}`,
      `发送钱包:${txnInfo.fromWallet || '-'}`,
      `接收钱包:${txnInfo.toWallet || '-'}`,
      `Fireblocks 交易 ID:${txnInfo.txnId || '-'}`,
      `Sumsub TR 记录 ID:${trTxnId || '-'}`,
    ].join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: toEmail,
      subject: `【Travel Rule】出金自动化交易${outcomeLabel}`,
      html,
      text,
    });
    console.log(`[NotificationModule] 自动化结果通知邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return info;
  }
}

module.exports = { NotificationService };
