'use strict';
/**
 * Travel Rule 邮件通知服务(nodemailer 封装)。
 * Travel Rule email notification service (nodemailer wrapper).
 *
 * 四个历史上独立演化的邮件发送方法共享同一个 mailer 单例,但各自的模板/文案保持独立。
 * 邮件正文统一使用英文（面向真实客户，不假设收件人母语）。收件人称呼：调用方应只在能确认
 * 这是一个已登记的本公司客户时才传 toName（用其登记的公司名）；其余场景不传 toName，
 * 模板统一显示 "Customer"，不使用任何未经验证的姓名来源（如 Fireblocks 交易备注、内部 userId）。
 * Four independently-evolved send methods share one mailer instance, but keep separate templates.
 * Email bodies are in English throughout (written for real customers, no assumption about the
 * recipient's native language). Recipient greeting: callers should only pass toName when they can
 * confirm the recipient is a registered company client (using its registered company name); every
 * other scenario omits toName and the template uniformly shows "Customer" — never an unverified
 * name source (e.g. a Fireblocks transaction memo, an internal userId).
 */
const nodemailer = require('nodemailer');
const { GraphMailTransport } = require('./graph-mail-transport');
const { resolveAsset } = require('../_shared/asset-resolver');

/**
 * 邮件里展示的币种/链一律用通用代码（USDT + ETH），而不是 Fireblocks assetId（USDT_ERC20）。
 * 返回浅拷贝，把对象里的 currencyCode/cryptoChain 转换掉；未注入转换器或没有这两个字段时原样返回。
 * Emails always show the generic code (USDT + ETH), not the Fireblocks assetId (USDT_ERC20).
 * Returns a shallow copy with the object's currencyCode/cryptoChain converted; returned as-is when no
 * converter is injected or neither field is present.
 */
function genericAsset(o) {
  if (!o || typeof o !== 'object' || (!o.currencyCode && !o.cryptoChain)) return o;
  const r = resolveAsset(o.currencyCode, o.cryptoChain);
  return { ...o, currencyCode: r.currencyCode, cryptoChain: r.cryptoChain ?? o.cryptoChain };
}

class NotificationService {
  /**
   * @param {object} config
   * @param {string} [config.transport]  - 'smtp'（默认）| 'graph'，见 getMailer()
   * @param {string} config.host
   * @param {number} config.port
   * @param {boolean} [config.secure]
   * @param {string} config.user
   * @param {string} config.pass
   * @param {string} [config.fromName]
   * @param {string} [config.fromAddress]
   * @param {string} [config.graphTenantId]
   * @param {string} [config.graphClientId]
   * @param {string} [config.graphClientSecret]
   * @param {string} [config.graphSenderMailbox]
   * @param {string} config.appBaseUrl   - 保留用于极端兜底（Sumsub 未返回 link 时的内部页面拼接，见 travel-rule-service.js 的 resolveSdkUrl）
   * @param {number} [config.sdkTtlSecs] - 用于邮件文案里的"链接将在 N 小时后过期"
   */
  constructor(config = {}) {
    this.config = config;
    this._mailer = null;
  }

  /**
   * 按 config.transport 返回 nodemailer transporter 或 GraphMailTransport 实例——两者都暴露
   * async sendMail({from,to,subject,html}) 方法，下面四个 send*Email() 业务方法不需要关心
   * 具体是哪一种，调用方式完全一致。'graph' 用于公司 M365 租户禁用了 SMTP AUTH 的场景，
   * 见 graph-mail-transport.js 头部注释。
   * Returns either an nodemailer transporter or a GraphMailTransport instance depending on
   * config.transport — both expose an async sendMail({from,to,subject,html}) method, so the four
   * send*Email() business methods below don't need to care which one it is, calling them identically
   * either way. 'graph' is for when a company M365 tenant has disabled SMTP AUTH — see the header
   * comment on graph-mail-transport.js.
   */
  getMailer() {
    if (!this._mailer) {
      if (this.config.transport === 'graph') {
        this._mailer = new GraphMailTransport({
          tenantId: this.config.graphTenantId,
          clientId: this.config.graphClientId,
          clientSecret: this.config.graphClientSecret,
          senderMailbox: this.config.graphSenderMailbox,
        });
      } else {
        this._mailer = nodemailer.createTransport({
          host: this.config.host,
          port: this.config.port,
          secure: !!this.config.secure,
          auth: { user: this.config.user, pass: this.config.pass },
        });
      }
    }
    return this._mailer;
  }

  isConfigured() {
    if (this.config.transport === 'graph') return this.getMailer().isConfigured();
    return !!(this.config.user && this.config.pass);
  }

  /**
   * 把 toEmail 拼成 nodemailer 的 `to` 头。toEmail 可能是单个地址，也可能是英文分号 ; 分隔的
   * 多个地址（本公司客户可配置多个合规提醒收件人，见 company-client-service.js 的
   * validateNotifyEmail()）——统一在这里拆分、重新用逗号+空格拼接（SMTP/RFC 5322 的标准分隔符，
   * 分号只是本项目 UI 层面选用的录入分隔符，两者不是一回事）。toName 给出时，同一个显示名套用
   * 到每个地址上（`"Name" <a@x.com>, "Name" <b@x.com>`）；未给出则只是逗号分隔的裸地址列表。
   *
   * Assembles toEmail into nodemailer's `to` header. toEmail may be a single address, or multiple
   * addresses separated by a semicolon ; (a company client can configure multiple compliance
   * notification recipients, see validateNotifyEmail() in company-client-service.js) — split and
   * rejoined here with comma-space (the SMTP/RFC 5322 standard separator; the semicolon is only
   * this project's UI-layer entry separator, the two are not the same thing). When toName is
   * given, the same display name is applied to every address
   * (`"Name" <a@x.com>, "Name" <b@x.com>`); when omitted, it's just a comma-separated list of bare
   * addresses.
   */
  formatRecipients(toEmail, toName) {
    const emails = String(toEmail || '').split(';').map(e => e.trim()).filter(Boolean);
    if (!emails.length) return toEmail;
    return toName ? emails.map(e => `"${toName}" <${e}>`).join(', ') : emails.join(', ');
  }

  /** toName 未提供（非已登记的本公司客户）时统一显示 "Customer"，绝不使用未经验证的姓名来源 */
  /** When toName is omitted (not a registered company client), uniformly displays "Customer" — never an unverified name source */
  greetingName(toName) {
    return toName || 'Customer';
  }

  buildSDKEmailHtml({ toName, sdkUrl, amount, currencyCode, direction, fromWallet, toWallet, txnId }) {
    currencyCode = resolveAsset(currencyCode).currencyCode;
    const isOut = direction !== 'in';
    const dirLabel = isOut ? 'Outbound' : 'Inbound';
    const dirColor = isOut ? '#f59e0b' : '#10b981';
    // headerBgColor 是 headerBg 渐变的纯色兜底——见 renderStatusTableEmail() 头部注释里关于
    // Outlook 渲染问题的说明，这里同一处理
    // headerBgColor is the solid-color fallback for the headerBg gradient — see the note on the
    // Outlook rendering issue in renderStatusTableEmail()'s header comment, handled the same way here
    const headerBgColor = isOut ? '#1a1a2e' : '#059669';
    const headerBg = isOut
      ? 'linear-gradient(135deg,#1a1a2e,#16213e)'
      : 'linear-gradient(135deg,#10b981,#059669)';
    const ttlHours = Math.round((this.config.sdkTtlSecs || 3600) / 3600);
    const name = this.greetingName(toName);

    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background-color:${headerBgColor};background:${headerBg};padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">⛓️ Travel Rule ${dirLabel} Confirmation</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">Please complete confirmation before the link expires</p>
  </td></tr>
  <tr><td style="padding:32px">
    <p style="color:#374151;font-size:15px;margin:0 0 12px">Dear ${name},</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      We've detected an <strong>${dirLabel.toLowerCase()}</strong> transaction on your account. Per Travel Rule compliance requirements, we need you to complete an information confirmation.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"
      style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;margin-bottom:24px">
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%">Amount</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e;font-weight:700">${amount} ${currencyCode}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Direction</td>
        <td style="padding:10px 16px;font-size:14px;color:${dirColor};font-weight:600;border-top:1px solid #e5e7eb">
          ${isOut ? '🔼' : '🔽'} ${dirLabel}
        </td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Sending Wallet</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${fromWallet || '-'}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Receiving Wallet</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${toWallet || '-'}</td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Transaction ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb">${txnId || '-'}</td>
      </tr>
    </table>
    <table width="100%" cellpadding="0" cellspacing="0">
      <tr><td align="center" style="padding-bottom:24px">
        <a href="${sdkUrl}"
          style="display:inline-block;background:#4f6ef7;color:#fff;padding:14px 36px;
                 border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">
          Complete Travel Rule Confirmation →
        </a>
      </td></tr>
    </table>
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      This link expires in <strong>${ttlHours} hour(s)</strong> · Contact support if you have any questions
    </p>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">This is an automated email — please do not reply directly</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  }

  /**
   * sdkUrl 应直接是 Sumsub /resources/tr/sdk/init 响应里的 link 字段（已经带这次调用提交的
   * txnInfo 上下文，官方文档 + 真实沙盒响应均已确认），由调用方通过
   * travel-rule-service.js 的 resolveSdkUrl() 解析后传入 —— 不在本方法内部拼接。
   * sdkUrl should be exactly the link field from the Sumsub /resources/tr/sdk/init response
   * (already carrying the txnInfo context submitted in that same call, confirmed by the official
   * docs and a real sandbox response) — resolved by the caller via
   * travel-rule-service.js's resolveSdkUrl() and passed in, not assembled inside this method.
   */
  async sendOutboundManualEmail({ toEmail, toName, sdkUrl, amount, currencyCode, direction = 'out', fromWallet, toWallet, txnId }) {
    currencyCode = resolveAsset(currencyCode).currencyCode;
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const dirLabel = direction === 'in' ? 'Inbound' : 'Outbound';
    const name = this.greetingName(toName);
    const ttlHours = Math.round((this.config.sdkTtlSecs || 3600) / 3600);

    const html = this.buildSDKEmailHtml({ toName, sdkUrl, amount, currencyCode, direction, fromWallet, toWallet, txnId });
    const text = [
      `Dear ${name},`,
      '',
      `Please click the link below to complete your ${dirLabel.toLowerCase()} Travel Rule confirmation:`,
      sdkUrl,
      '',
      `Amount: ${amount} ${currencyCode}`,
      `Direction: ${dirLabel}`,
      `Sending wallet: ${fromWallet || '-'}`,
      `Receiving wallet: ${toWallet || '-'}`,
      `Transaction ID: ${txnId || '-'}`,
      '',
      `This link expires in ${ttlHours} hour(s).`,
    ].join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail, toName),
      subject: `[Travel Rule] Please Confirm Your Outbound Transaction`,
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
  buildTransactionEmailHtml({ dirLabel, isOut, sdkUrl, amount, currencyCode, fromWallet, toWallet, txnId, toName, headerTitle, headerSubtitle, introText, buttonText, noticeText }) {
    currencyCode = resolveAsset(currencyCode).currencyCode;
    const color = isOut ? '#f59e0b' : '#10b981';
    // 纯色兜底,见 buildSDKEmailHtml() 里 headerBgColor 的同一条注释
    // Solid-color fallback, same rationale as headerBgColor in buildSDKEmailHtml()
    const headerBgColor = isOut ? '#1a1a2e' : '#059669';
    const headerBg = isOut
      ? 'linear-gradient(135deg,#1a1a2e,#16213e)'
      : 'linear-gradient(135deg,#10b981,#059669)';
    const btnColor = isOut ? '#4f6ef7' : '#10b981';
    const ttlHours = Math.round((this.config.sdkTtlSecs || 3600) / 3600);
    // 称呼可能是对手方公司全称（如 "Smith & Sons"），进 HTML 前转义
    // The greeting may be a counterparty company's full name (e.g. "Smith & Sons"), escaped before going into HTML
    const name = String(this.greetingName(toName)).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // noticeText：置顶的醒目提示条（纯文本，这里转义），供内部抄送副本说明"这份链接发给了谁/没发给任何人"
    // noticeText: a prominent banner at the top (plain text, escaped here), used by the internal copy to
    // say who the link went to — or that it went to nobody
    const noticeSection = noticeText
      ? `<p style="background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;color:#92400e;font-size:13px;line-height:1.6;margin:0 0 20px;padding:10px 14px">${String(noticeText).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`
      : '';

    const actionSection = sdkUrl
      ? `<table width="100%" cellpadding="0" cellspacing="0">
          <tr><td align="center" style="padding-bottom:24px">
            <a href="${sdkUrl}"
              style="display:inline-block;background:${btnColor};color:#fff;padding:14px 36px;
                     border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">
              ${buttonText || 'Complete Travel Rule Confirmation →'}
            </a>
          </td></tr>
        </table>`
      : `<p style="text-align:center;color:#6b7280;font-size:13px;padding:12px 0;border:1px dashed #e5e7eb;border-radius:8px">
          This is an inbound transaction notice. If a Travel Rule confirmation is required, please contact support or await further instructions.
        </p>`;

    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background-color:${headerBgColor};background:${headerBg};padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">${headerTitle || `⛓️ Travel Rule ${dirLabel} ${sdkUrl ? 'Confirmation' : 'Notice'}`}</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">${headerSubtitle || (sdkUrl ? 'Please complete confirmation before the link expires' : 'An automated transaction notice')}</p>
  </td></tr>
  <tr><td style="padding:32px">
    ${noticeSection}
    <p style="color:#374151;font-size:15px;margin:0 0 12px">Dear ${name},</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      ${introText || `We've detected an <strong>${dirLabel.toLowerCase()}</strong> transaction on your account. Per Travel Rule compliance requirements, ${sdkUrl ? 'we need you to complete an information confirmation.' : 'this transaction has been recorded in our system.'}`}
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"
      style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;margin-bottom:24px">
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%">Amount</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e;font-weight:700">${amount} ${currencyCode}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Direction</td>
        <td style="padding:10px 16px;font-size:14px;color:${color};font-weight:600;border-top:1px solid #e5e7eb">
          ${isOut ? '🔼' : '🔽'} ${dirLabel}
        </td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Sending Wallet</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${fromWallet || '-'}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Receiving Wallet</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${toWallet || '-'}</td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Transaction ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb">${txnId || '-'}</td>
      </tr>
    </table>
    ${actionSection}
    ${sdkUrl ? `<p style="color:#9ca3af;font-size:12px;text-align:center;margin:8px 0 0">
      This link expires in <strong>${ttlHours} hour(s)</strong> · Contact support if you have any questions
    </p>` : ''}
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">This is an automated email — please do not reply directly</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  }

  /**
   * sdkUrl（可选）应直接是 Sumsub /resources/tr/sdk/init 响应里的 link 字段，由调用方通过
   * travel-rule-service.js 的 resolveSdkUrl() 解析后传入；缺省（如直接API提交成功、无需SDK的
   * 场景）则发送不含操作按钮的纯通知邮件。
   * sdkUrl (optional) should be exactly the link field from the Sumsub /resources/tr/sdk/init
   * response, resolved by the caller via resolveSdkUrl() in travel-rule-service.js; when omitted
   * (e.g. the direct-API submission succeeded and no SDK step is needed), a plain notice email
   * with no action button is sent instead.
   */
  async sendTransactionEmail({ toEmail, toName, sdkUrl, txnInfo }) {
    txnInfo = genericAsset(txnInfo);
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }

    const isOut = txnInfo.direction !== 'in';
    const dirLabel = isOut ? 'Outbound' : 'Inbound';
    const name = this.greetingName(toName);

    const html = this.buildTransactionEmailHtml({
      dirLabel, isOut, sdkUrl, toName,
      amount: txnInfo.amount,
      currencyCode: txnInfo.currencyCode,
      fromWallet: txnInfo.fromWallet,
      toWallet: txnInfo.toWallet,
      txnId: txnInfo.txnId,
    });

    const text = [
      `Dear ${name},`,
      '',
      sdkUrl
        ? `Please click the link below to complete your ${dirLabel.toLowerCase()} Travel Rule confirmation:\n${sdkUrl}`
        : `We've detected an ${dirLabel.toLowerCase()} transaction on your account. This transaction has been recorded in our system.`,
      '',
      `Amount: ${txnInfo.amount} ${txnInfo.currencyCode}  |  Direction: ${dirLabel}`,
      `Sending wallet: ${txnInfo.fromWallet || '-'}`,
      `Receiving wallet: ${txnInfo.toWallet || '-'}`,
      txnInfo.txnId ? `Transaction ID: ${txnInfo.txnId}` : '',
    ].filter(Boolean).join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail, toName),
      subject: `[Travel Rule] ${dirLabel} Transaction ${sdkUrl ? 'Confirmation' : 'Notice'}`,
      html,
      text,
    });

    console.log(`[NotificationModule] 邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return info;
  }

  /**
   * Unhosted Wallet 钱包所有权验证邮件（交易的对手方钱包被 Sumsub VASP Attribution 判定为
   * unhosted 时触发，出金/入金均可能触发，见 unhosted-wallet-service.js）。复用
   * buildTransactionEmailHtml 的表格/按钮结构，只替换标题/文案/按钮文案 —— 不新建一套模板。
   * sdkUrl 是 Sumsub 直接签发的外部 WebSDK 链接（generateWebSDKLink 的 url 字段），与
   * sendTransactionEmail 的 sdkUrl 来源不同（一个来自 websdkLink 接口的 url，一个来自
   * tr/sdk/init 接口的 link），因此单独一个方法，而非往 sendTransactionEmail 里加分支。
   *
   * Unhosted Wallet ownership-verification email (triggered when Sumsub's VASP Attribution judges
   * a transaction's counterparty wallet as unhosted — can fire for either outbound or inbound, see
   * unhosted-wallet-service.js). Reuses buildTransactionEmailHtml's table/button structure, only
   * swapping the title/copy/button text — no separate template is built. sdkUrl here is the
   * external WebSDK link issued directly by Sumsub (the websdkLink endpoint's url field) — a
   * different source from sendTransactionEmail's sdkUrl (that one comes from the tr/sdk/init
   * endpoint's link field) — hence a separate method rather than a branch inside
   * sendTransactionEmail.
   */
  async sendWalletVerificationEmail({ toEmail, toName, sdkUrl, txnInfo = {}, recipientRole = 'client', noticeText }) {
    txnInfo = genericAsset(txnInfo);
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    // isOut/dirLabel 跟随 txnInfo.direction（与 sendTransactionEmail 一致）——此前这里硬编码为
    // Outbound，是因为该方法最初只服务于"出金受益人钱包被判定 unhosted"这一个场景；后来
    // unhosted-wallet-service.js 的 onHold 自动补救逻辑扩展到同时覆盖入金场景后，这里没有同步
    // 改成跟随实际方向，导致入金交易也会收到写着 Outbound 的验证邮件。
    // isOut/dirLabel follow txnInfo.direction (same as sendTransactionEmail) — this was previously
    // hardcoded to Outbound because the method originally only served the "outbound beneficiary
    // wallet judged unhosted" scenario; once unhosted-wallet-service.js's onHold remediation logic
    // was extended to also cover inbound, this wasn't updated to follow the real direction, so
    // inbound transactions were sent verification emails labeled Outbound.
    const isOut = txnInfo.direction !== 'in';
    const dirLabel = isOut ? 'Outbound' : 'Inbound';
    const name = this.greetingName(toName);
    // 需要验证归属的 unhosted 钱包永远是"对手方"那一侧：出金是外部接收方，入金是外部发送方。
    // 调用方传入的 fromWallet/toWallet 已按真实资金流向标注（入金时 from=外部发送方）。
    // The unhosted wallet needing verification is always the counterparty's side: the external
    // receiver on outbound, the external sender on inbound. The caller passes fromWallet/toWallet
    // already labeled by the real flow of funds (inbound: from = the external sender).
    const unhostedSide = isOut ? 'receiving' : 'sending';
    const unhostedAddr = isOut ? txnInfo.toWallet : txnInfo.fromWallet;

    // recipientRole='counterparty'：收件人是持有该钱包的对手方（而非发起这笔交易的我方客户），
    // 文案改成"请确认该钱包归你所有"，不再说"你的一笔交易"。默认 'client' 保持原文案不变。
    // recipientRole='counterparty': the recipient is the counterparty holding the wallet (not our own
    // client who initiated the transaction), so the copy asks "please confirm this wallet is yours"
    // instead of "one of your transactions". The default 'client' keeps the original copy unchanged.
    const isCpty = recipientRole === 'counterparty';
    const introText = isCpty
      ? `An <strong>${dirLabel.toLowerCase()}</strong> transaction involves a wallet registered under your name, which could not be automatically attributed to a VASP (Unhosted Wallet). Per Travel Rule compliance requirements, we need you to confirm that this wallet belongs to you before the transaction can proceed.`
      : `We've detected that the ${unhostedSide} wallet on one of your <strong>${dirLabel.toLowerCase()}</strong> transactions could not be automatically attributed to a VASP (Unhosted Wallet). Per Travel Rule compliance requirements, wallet ownership verification is required before this transaction can proceed.`;
    const textIntro = isCpty
      ? `An ${dirLabel.toLowerCase()} transaction involves a wallet registered under your name, which could not be automatically attributed to a VASP (Unhosted Wallet). Please confirm that this wallet belongs to you before the transaction can proceed:`
      : `We've detected that the ${unhostedSide} wallet on one of your ${dirLabel.toLowerCase()} transactions could not be automatically attributed to a VASP (Unhosted Wallet). Please complete ownership verification before this transaction can proceed:`;

    const html = this.buildTransactionEmailHtml({
      dirLabel, isOut, sdkUrl, toName, noticeText,
      amount: txnInfo.amount,
      currencyCode: txnInfo.currencyCode,
      fromWallet: txnInfo.fromWallet,
      toWallet: txnInfo.toWallet,
      txnId: txnInfo.txnId,
      headerTitle: isCpty ? '🔐 Wallet Ownership Confirmation' : '🔐 Unhosted Wallet Ownership Verification',
      headerSubtitle: 'Please complete verification before the link expires — the transaction cannot proceed otherwise',
      introText,
      buttonText: isCpty ? 'Confirm Wallet Ownership →' : 'Complete Wallet Ownership Verification →',
    });

    const text = [
      noticeText ? `[${noticeText}]\n` : '',
      `Dear ${name},`,
      '',
      textIntro,
      sdkUrl,
      '',
      `Amount: ${txnInfo.amount} ${txnInfo.currencyCode}`,
      `Sending wallet: ${txnInfo.fromWallet || '-'}`,
      `Receiving wallet: ${txnInfo.toWallet || '-'}`,
      `Wallet to verify (${unhostedSide}): ${unhostedAddr || '-'}`,
      txnInfo.txnId ? `Transaction ID: ${txnInfo.txnId}` : '',
    ].filter(Boolean).join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail, toName),
      subject: isCpty ? '[Travel Rule] Please Confirm Wallet Ownership' : '[Travel Rule] Please Complete Unhosted Wallet Ownership Verification',
      html,
      text,
    });
    console.log(`[NotificationModule] Unhosted Wallet 验证邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return info;
  }

  /**
   * 对手方确认提醒邮件：新白名单 / 入金新发现的对手方条目缺 client notify email 时，发给关联的本公司
   * 客户，邮件里的 link 是仅限这条记录的确认页链接（见 counterparty-confirm-service.js）。
   * entryInfo: { walletAddress, walletName?, currencyCode?, cryptoChain?, identity?, reasonText }
   * noticeText（可选）：置顶提示条，供抄送运营的副本说明收件情况。
   *
   * Counterparty confirmation reminder: sent to the linked company client when a new whitelisted wallet /
   * inbound-discovered counterparty entry lacks a client notify email; the link is the confirm page
   * scoped to that single record (see counterparty-confirm-service.js).
   * entryInfo: { walletAddress, walletName?, currencyCode?, cryptoChain?, identity?, reasonText }
   * noticeText (optional): a banner at the top, used by the ops copy to explain who it reached.
   */
  async sendCounterpartyConfirmEmail({ toEmail, toName, link, entryInfo = {}, noticeText }) {
    entryInfo = genericAsset(entryInfo);
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const name = this.greetingName(toName);
    const ttlDays = parseInt(process.env.CONFIRM_LINK_TTL_DAYS, 10) > 0 ? parseInt(process.env.CONFIRM_LINK_TTL_DAYS, 10) : 7;
    const asset = [entryInfo.currencyCode, entryInfo.cryptoChain].filter(Boolean).join(' · ');
    // 冲突确认：同一地址 + 资产已有一份不同的信息，把「现有」和「最新」并排摆给客户，由客户在确认页二选一
    // Conflict confirmation: the same address + asset already has different details; "existing" and "latest" are
    // put side by side for the client, who picks one on the confirm page
    const cf = entryInfo.conflict || null;
    const rows = [
      ['Wallet address', `<span style="font-family:monospace;font-size:11px;word-break:break-all">${esc(entryInfo.walletAddress)}</span>`],
      entryInfo.walletName ? ['Wallet name', esc(entryInfo.walletName)] : null,
      asset ? ['Asset / chain', esc(asset)] : null,
      cf
        ? ['Existing information', esc([cf.existingIdentity || '(no name)', cf.existingEmail].filter(Boolean).join(' · '))]
        : (entryInfo.identity ? ['Identity on file', esc(entryInfo.identity)] : null),
      cf ? ['Latest information', esc(cf.latestIdentity || '(no name)')] : null,
    ].filter(Boolean);
    const rowsHtml = rows.map(([k, v], i) => `
      <tr${i % 2 === 0 ? ' style="background:#f8fafc"' : ''}>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%${i ? ';border-top:1px solid #e5e7eb' : ''}">${k}</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e${i ? ';border-top:1px solid #e5e7eb' : ''}">${v}</td>
      </tr>`).join('');
    const notice = noticeText
      ? `<p style="background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;color:#92400e;font-size:13px;line-height:1.6;margin:0 0 20px;padding:10px 14px">${esc(noticeText)}</p>`
      : '';

    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background-color:#1a1a2e;background:linear-gradient(135deg,#1a1a2e,#16213e);padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">${cf ? '📇 Different Details Received for a Known Wallet' : '📇 Please Confirm a Counterparty Wallet'}</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">${cf ? 'Please choose which details to keep' : 'Your confirmation is needed to complete the counterparty details'}</p>
  </td></tr>
  <tr><td style="padding:32px">
    ${notice}
    <p style="color:#374151;font-size:15px;margin:0 0 12px">Dear ${esc(name)},</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      ${esc(entryInfo.reasonText || 'A new counterparty wallet was recorded.')}
      ${cf
        ? 'Please open the link and choose whether to use the latest information (it becomes the active record and the existing one is retired) or keep the existing information (the latest is discarded).'
        : 'Please review the details below and confirm who owns this wallet, and which email address should receive wallet-ownership requests for it.'}
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;margin-bottom:24px">${rowsHtml}</table>
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding-bottom:24px">
      <a href="${esc(link)}" style="display:inline-block;background:#4f6ef7;color:#fff;padding:14px 36px;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">${cf ? 'Review and Decide →' : 'Review and Confirm →'}</a>
    </td></tr></table>
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:8px 0 0">
      This link works for this wallet only and expires in <strong>${ttlDays} day(s)</strong> · Contact support if you have any questions
    </p>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">This is an automated email — please do not reply directly</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

    const text = [
      noticeText ? `[${noticeText}]\n` : '',
      `Dear ${name},`,
      '',
      cf
        ? `${entryInfo.reasonText} Please open the link and choose whether to use the latest information (it becomes the active record and the existing one is retired) or keep the existing information:`
        : `${entryInfo.reasonText || 'A new counterparty wallet was recorded.'} Please review the details and confirm who owns this wallet, and which email address should receive wallet-ownership requests for it:`,
      link,
      '',
      `Wallet address: ${entryInfo.walletAddress || '-'}`,
      entryInfo.walletName ? `Wallet name: ${entryInfo.walletName}` : '',
      asset ? `Asset / chain: ${asset}` : '',
      cf ? `Existing information: ${[cf.existingIdentity || '(no name)', cf.existingEmail].filter(Boolean).join(' · ')}` : '',
      cf ? `Latest information: ${cf.latestIdentity || '(no name)'}` : '',
      !cf && entryInfo.identity ? `Identity on file: ${entryInfo.identity}` : '',
      '',
      `This link works for this wallet only and expires in ${ttlDays} day(s).`,
    ].filter(v => v !== '' || false).join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail, toName),
      subject: cf ? '[Travel Rule] Please Review Conflicting Counterparty Details' : '[Travel Rule] Please Confirm a Counterparty Wallet',
      html,
      text,
    });
    console.log(`[NotificationModule] 对手方确认邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return info;
  }

  /**
   * 新白名单「已自动沿用通知邮箱」的告知邮件：同一个白名单名称下新增了一个钱包地址，它的客户信息和对手方通知邮箱是
   * 自动沿用同名下已有记录的——这封邮件只是告知，**没有确认链接**，客户不需要操作；信息有误或需要修改时，请登录
   * Counterparty Management 页面更改（pageUrl 是该页面的地址，需要登录）。noticeText（可选）是置顶提示条，供抄送
   * 内部的那份说明收件情况。
   * entryInfo: { walletAddress, walletName, currencyCode, cryptoChain, identity, notifyEmail }
   * Informational email for "a new whitelist entry whose notification email was reused automatically": a new wallet
   * address was added under an existing whitelist name, and its customer details and counterparty notification email
   * were carried over from the existing record(s) under that name — this email only informs, it has **no confirmation
   * link** and needs no action; if anything is wrong or needs changing, please sign in to the Counterparty Management
   * page to change it (pageUrl is that page's address, login required). noticeText (optional) is a banner at the top,
   * used by the internal copy to explain who it reached.
   */
  async sendWhitelistAutoFilledEmail({ toEmail, toName, entryInfo = {}, pageUrl, noticeText }) {
    entryInfo = genericAsset(entryInfo);
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const name = this.greetingName(toName);
    const asset = [entryInfo.currencyCode, entryInfo.cryptoChain].filter(Boolean).join(' · ');
    const rows = [
      entryInfo.walletName ? ['Whitelist name', esc(entryInfo.walletName)] : null,
      ['Wallet address', `<span style="font-family:monospace;font-size:11px;word-break:break-all">${esc(entryInfo.walletAddress)}</span>`],
      asset ? ['Asset / network', esc(asset)] : null,
      ['Customer details', esc(entryInfo.identity || '—')],
      ['Notification email', esc(entryInfo.notifyEmail || '—')],
    ].filter(Boolean);
    const rowsHtml = rows.map(([k, v], i) => `
      <tr${i % 2 === 0 ? ' style="background:#f8fafc"' : ''}>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%${i ? ';border-top:1px solid #e5e7eb' : ''}">${k}</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e${i ? ';border-top:1px solid #e5e7eb' : ''}">${v}</td>
      </tr>`).join('');
    const notice = noticeText
      ? `<p style="background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;color:#92400e;font-size:13px;line-height:1.6;margin:0 0 20px;padding:10px 14px">${esc(noticeText)}</p>`
      : '';
    const intro = 'A new whitelist entry has been added. Because it sits under a whitelist name that is already registered, its customer details and notification email were filled in automatically from the existing record under the same whitelist name. No action is required.';
    const change = 'If any of this needs to be changed, please sign in to the Counterparty Management page and update it there.';

    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background-color:#1a1a2e;background:linear-gradient(135deg,#1a1a2e,#16213e);padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">📇 New Whitelist Entry Added</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">For your information — customer details were filled in automatically</p>
  </td></tr>
  <tr><td style="padding:32px">
    ${notice}
    <p style="color:#374151;font-size:15px;margin:0 0 12px">Dear ${esc(name)},</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">${esc(intro)}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;margin-bottom:24px">${rowsHtml}</table>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">${esc(change)}</p>
    ${pageUrl ? `<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding-bottom:8px">
      <a href="${esc(pageUrl)}" style="display:inline-block;background:#4f6ef7;color:#fff;padding:14px 36px;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">Open Counterparty Management →</a>
    </td></tr></table>` : ''}
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">This is an automated email — please do not reply directly</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

    const text = [
      noticeText ? `[${noticeText}]\n` : '',
      `Dear ${name},`,
      '',
      intro,
      '',
      entryInfo.walletName ? `Whitelist name: ${entryInfo.walletName}` : '',
      `Wallet address: ${entryInfo.walletAddress || '-'}`,
      asset ? `Asset / network: ${asset}` : '',
      `Customer details: ${entryInfo.identity || '-'}`,
      `Notification email: ${entryInfo.notifyEmail || '-'}`,
      '',
      change,
      pageUrl ? `Counterparty Management: ${pageUrl}` : '',
    ].filter(v => v !== '').join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail, toName),
      subject: '[Travel Rule] New Whitelist Entry Added — Please Review',
      html,
      text,
    });
    console.log(`[NotificationModule] 白名单自动沿用邮箱告知邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return info;
  }

  /**
   * 冲突处理结果告知：客户在确认页对「同一钱包不同信息」做出选择（使用最新信息 / 保留现有信息）之后，不论选哪个，
   * 都给对应本公司客户的白名单管理邮箱发一封（抄送完成通知邮箱）：写明这个地址 + 资产现在绑定的是什么信息，
   * 并请他们到源钱包系统（Fireblocks）里手动清理那条多余的重复白名单地址。系统不会替客户删除 Fireblocks 里的
   * 任何东西。没有确认链接。entryInfo: { walletAddress, currencyCode, cryptoChain, outcome: 'replaced'|'kept',
   * bound: { identity, type, notifyEmail, vaspInternalId, externalUserId }, duplicate: { name, walletId, walletType } | null }。
   * duplicate = 要客户去 Fireblocks 删除的那个被舍弃的白名单地址（keep=新加的那条，使用最新=原来的旧那条）；
   * 为 null（被舍弃的是人工录入的旧记录，没有 Fireblocks 钱包）时邮件不带清理步骤。
   * noticeText（可选）：置顶提示条，供抄送内部的那份说明收件情况。
   *
   * Conflict-resolution result: after the client picks on the confirm page for "different details for the same
   * wallet" (use the latest / keep the existing), whichever they choose, the linked company client's whitelist
   * management email gets one (with a copy to the completion mailbox): what details this address + asset is now bound
   * to, and a request to manually clean up the redundant duplicate whitelist address in the source wallet system
   * (Fireblocks). The system never deletes anything in Fireblocks on the client's behalf. No confirmation link.
   */
  async sendConflictResolvedEmail({ toEmail, toName, entryInfo = {}, noticeText }) {
    entryInfo = genericAsset(entryInfo);
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const name = this.greetingName(toName);
    const asset = [entryInfo.currencyCode, entryInfo.cryptoChain].filter(Boolean).join(' · ');
    const bound = entryInfo.bound || {};
    const dup = entryInfo.duplicate || {};
    const replaced = entryInfo.outcome === 'replaced';
    const choice = replaced
      ? 'You chose to use the latest information, so it is now the active record for this wallet address and asset, and the previous record has been retired.'
      : 'You chose to keep the existing information, so the details below remain bound to this wallet address and asset, and the latest details were discarded.';
    const typeLabel = bound.type === 'company' ? 'Company' : bound.type === 'individual' ? 'Individual' : null;
    const mono = v => `<span style="font-family:monospace;font-size:11px;word-break:break-all">${esc(v)}</span>`;
    const boundRows = [
      ['Wallet address', mono(entryInfo.walletAddress)],
      asset ? ['Asset / network', esc(asset)] : null,
      typeLabel ? ['Type', esc(typeLabel)] : null,
      ['Customer details', esc(bound.identity || '—')],
      ['Notification email', esc(bound.notifyEmail || '—')],
      bound.vaspInternalId ? ['VASP ID', esc(bound.vaspInternalId)] : null,
      bound.externalUserId ? ['External user ID', esc(bound.externalUserId)] : null,
    ].filter(Boolean);
    const dupRows = [
      dup.name ? ['Whitelist name', esc(dup.name)] : null,
      dup.walletId ? ['Wallet ID', mono(dup.walletId)] : null,
      dup.walletType ? ['Wallet type', esc(dup.walletType)] : null,
      ['Wallet address', mono(entryInfo.walletAddress)],
      asset ? ['Asset / network', esc(asset)] : null,
    ].filter(Boolean);
    const table = rows => `<table width="100%" cellpadding="0" cellspacing="0" style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;margin-bottom:24px">${rows.map(([k, v], i) => `
      <tr${i % 2 === 0 ? ' style="background:#f8fafc"' : ''}>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%${i ? ';border-top:1px solid #e5e7eb' : ''}">${k}</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e${i ? ';border-top:1px solid #e5e7eb' : ''}">${v}</td>
      </tr>`).join('')}</table>`;
    const notice = noticeText
      ? `<p style="background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;color:#92400e;font-size:13px;line-height:1.6;margin:0 0 20px;padding:10px 14px">${esc(noticeText)}</p>`
      : '';
    const cleanupHeading = replaced ? 'Action needed: remove the previous whitelist entry' : 'Action needed: remove the duplicate whitelist entry';
    const cleanup = replaced
      ? 'This address is registered in your Fireblocks workspace more than once. Please manually remove the previous whitelist entry below from Fireblocks, so that only the latest entry remains for this address and asset. We do not remove anything in Fireblocks on your behalf.'
      : 'This address was added to your Fireblocks workspace more than once. Please manually remove the duplicate whitelist entry below from Fireblocks, so that only one entry remains for this address and asset. We do not remove anything in Fireblocks on your behalf.';
    const cleanupNote = 'Removing it does not affect the details bound to the address above.';
    const noCleanup = 'The previous record was not a Fireblocks whitelist entry, so there is nothing to remove from Fireblocks.';

    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background-color:#1a1a2e;background:linear-gradient(135deg,#1a1a2e,#16213e);padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">✅ Wallet Details Confirmed</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">${entryInfo.duplicate ? 'One more step — please remove the retired whitelist entry' : 'The details below are now in force'}</p>
  </td></tr>
  <tr><td style="padding:32px">
    ${notice}
    <p style="color:#374151;font-size:15px;margin:0 0 12px">Dear ${esc(name)},</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">${esc(choice)}</p>
    <p style="color:#111827;font-size:14px;font-weight:700;margin:0 0 8px">Details now bound to this address</p>
    ${table(boundRows)}
    ${entryInfo.duplicate ? `<p style="color:#111827;font-size:14px;font-weight:700;margin:0 0 8px">${esc(cleanupHeading)}</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 12px">${esc(cleanup)}</p>
    ${table(dupRows)}
    <p style="color:#6b7280;font-size:13px;line-height:1.7;margin:0">${esc(cleanupNote)}</p>`
      : `<p style="color:#6b7280;font-size:13px;line-height:1.7;margin:0">${esc(noCleanup)}</p>`}
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">This is an automated email — please do not reply directly</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

    const text = [
      noticeText ? `[${noticeText}]\n` : '',
      `Dear ${name},`,
      '',
      choice,
      '',
      'Details now bound to this address',
      `Wallet address: ${entryInfo.walletAddress || '-'}`,
      asset ? `Asset / network: ${asset}` : '',
      typeLabel ? `Type: ${typeLabel}` : '',
      `Customer details: ${bound.identity || '-'}`,
      `Notification email: ${bound.notifyEmail || '-'}`,
      bound.vaspInternalId ? `VASP ID: ${bound.vaspInternalId}` : '',
      bound.externalUserId ? `External user ID: ${bound.externalUserId}` : '',
      '',
      ...(entryInfo.duplicate ? [
        cleanupHeading,
        cleanup,
        dup.name ? `Whitelist name: ${dup.name}` : '',
        dup.walletId ? `Wallet ID: ${dup.walletId}` : '',
        dup.walletType ? `Wallet type: ${dup.walletType}` : '',
        `Wallet address: ${entryInfo.walletAddress || '-'}`,
        '',
        cleanupNote,
      ] : [noCleanup]),
    ].filter(v => v !== '').join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail, toName),
      subject: !entryInfo.duplicate ? '[Travel Rule] Wallet Details Confirmed'
        : replaced ? '[Travel Rule] Wallet Details Confirmed — Please Remove the Previous Whitelist Entry'
        : '[Travel Rule] Wallet Details Confirmed — Please Remove the Duplicate Whitelist Entry',
      html,
      text,
    });
    console.log(`[NotificationModule] 冲突处理结果告知邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return info;
  }

  /**
   * 入金陌生发送方通知：本公司客户的收款地址收到一笔来自「尚未在 Fireblocks 白名单」的地址的入金，请客户先为
   * 这个对手方创建白名单，之后系统会再发带确认链接的邮件（见 inbound-whitelist-service.js）。reminder=true 时是
   * 过了若干天仍未白名单的提醒。info: { senderAddress, network, asset, amount, receivingAddress, txnId, receivedAt, daysWaiting }。
   * noticeText（可选）：置顶提示条，供抄送内部的那份说明收件情况。
   *
   * Inbound unknown-sender notice: the company client's receiving address got a deposit from an address that is
   * not whitelisted in Fireblocks yet; asks the client to whitelist this counterparty first, after which the
   * system sends the email with the confirmation link (see inbound-whitelist-service.js). reminder=true is the
   * follow-up after several days still without a whitelist. noticeText (optional) is a banner at the top, used
   * by the internal copy to explain who it reached.
   */
  async sendUnwhitelistedSenderEmail({ toEmail, toName, info = {}, reminder = false, noticeText }) {
    // info.asset / info.network 是币种 / 链，同样转换成通用代码
    // info.asset / info.network are the currency / chain; converted to the generic codes too
    if (info.asset || info.network) {
      const r = resolveAsset(info.asset, info.network);
      info = { ...info, asset: r.currencyCode, network: r.cryptoChain ?? info.network };
    }
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const name = this.greetingName(toName);
    const asset = [info.asset, info.network].filter(Boolean).join(' · ');
    const intro = reminder
      ? `This is a reminder: a deposit from an address that is still not whitelisted in Fireblocks has been waiting${info.daysWaiting ? ` for ${info.daysWaiting} day(s)` : ''}. The transaction cannot be completed until the sender is identified.`
      : 'A deposit to your account arrived from an address that is not whitelisted in Fireblocks yet. Under Travel Rule requirements the sender must be identified, so please create a whitelist entry for this counterparty first.';
    const rows = [
      ['Sender address', `<span style="font-family:monospace;font-size:11px;word-break:break-all">${esc(info.senderAddress)}</span>`],
      asset ? ['Network / asset', esc(asset)] : null,
      info.amount !== undefined && info.amount !== null ? ['Amount', esc(`${info.amount} ${info.asset || ''}`.trim())] : null,
      info.receivingAddress ? ['Receiving address', `<span style="font-family:monospace;font-size:11px;word-break:break-all">${esc(info.receivingAddress)}</span>`] : null,
      info.txnId ? ['Deposit transaction', `<span style="font-family:monospace;font-size:11px;word-break:break-all">${esc(info.txnId)}</span>`] : null,
      info.receivedAt ? ['Received at', esc(info.receivedAt)] : null,
    ].filter(Boolean);
    const rowsHtml = rows.map(([k, v], i) => `
      <tr${i % 2 === 0 ? ' style="background:#f8fafc"' : ''}>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%${i ? ';border-top:1px solid #e5e7eb' : ''}">${k}</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e${i ? ';border-top:1px solid #e5e7eb' : ''}">${v}</td>
      </tr>`).join('');
    const notice = noticeText
      ? `<p style="background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;color:#92400e;font-size:13px;line-height:1.6;margin:0 0 20px;padding:10px 14px">${esc(noticeText)}</p>`
      : '';
    const steps = [
      'In Fireblocks, in the same workspace that received the deposit, add the sender address above to the whitelist for this asset.',
      'Name the wallet <code style="background:#eef0f6;padding:1px 6px;border-radius:4px">XXXXXX-COM-Company Name_externalUserId</code> for a company, or <code style="background:#eef0f6;padding:1px 6px;border-radius:4px">XXXXXX-IND-First+Last_externalUserId</code> for an individual — the system reads the owner\'s identity from the name.',
      'As soon as we see the new whitelist entry, we will email you a link to review and confirm the counterparty details.',
    ];
    const stepsHtml = steps.map((t, i) => `<tr><td style="vertical-align:top;padding:4px 10px 4px 0;color:#4f6ef7;font-weight:700">${i + 1}.</td><td style="padding:4px 0;font-size:14px;color:#374151;line-height:1.6">${t}</td></tr>`).join('');

    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background-color:#1a1a2e;background:linear-gradient(135deg,#10b981,#059669);padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">${reminder ? '⏰ Reminder: ' : '📥 '}Deposit From an Unwhitelisted Address</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.75);font-size:13px">Action needed: please whitelist the sender in Fireblocks</p>
  </td></tr>
  <tr><td style="padding:32px">
    ${notice}
    <p style="color:#374151;font-size:15px;margin:0 0 12px">Dear ${esc(name)},</p>
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">${esc(intro)}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;margin-bottom:24px">${rowsHtml}</table>
    <p style="color:#1a1a2e;font-size:14px;font-weight:700;margin:0 0 8px">What to do</p>
    <table cellpadding="0" cellspacing="0" style="margin-bottom:8px">${stepsHtml}</table>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">This is an automated email — please do not reply directly</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

    const text = [
      noticeText ? `[${noticeText}]\n` : '',
      `Dear ${name},`,
      '',
      intro,
      '',
      `Sender address: ${info.senderAddress || '-'}`,
      asset ? `Network / asset: ${asset}` : '',
      info.amount !== undefined && info.amount !== null ? `Amount: ${`${info.amount} ${info.asset || ''}`.trim()}` : '',
      info.receivingAddress ? `Receiving address: ${info.receivingAddress}` : '',
      info.txnId ? `Deposit transaction: ${info.txnId}` : '',
      info.receivedAt ? `Received at: ${info.receivedAt}` : '',
      '',
      'What to do:',
      '1. In Fireblocks, in the same workspace that received the deposit, add the sender address to the whitelist for this asset.',
      '2. Name the wallet XXXXXX-COM-Company Name_externalUserId (company) or XXXXXX-IND-First+Last_externalUserId (individual).',
      '3. As soon as we see the new whitelist entry, we will email you a link to review and confirm the counterparty details.',
    ].filter(v => v !== '').join('\n');

    const info2 = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail, toName),
      subject: reminder ? '[Travel Rule] Reminder: Please Whitelist the Sender of a Deposit' : '[Travel Rule] Deposit From an Unwhitelisted Address — Please Whitelist the Sender',
      html,
      text,
    });
    console.log(`[NotificationModule] 入金陌生发送方通知已发送 → ${toEmail} | messageId: ${info2.messageId}`);
    return info2;
  }

  /**
   * 出金自动化流程（如全自动本公司客户→外公司客户场景）的 TR 审核结果通知邮件——
   * 纯结果告知，不含 SDK 确认链接，与 sendTransactionEmail/sendOutboundManualEmail 并列使用同一个 mailer 实例。
   * TR review outcome notification email for outbound automation flows (e.g. the fully-automated
   * our-company-client → external-company-client scenario) — a plain outcome notice, no SDK
   * confirmation link. Shares the same mailer instance as sendTransactionEmail/sendOutboundManualEmail.
   */
  async sendAutomationOutcomeEmail({ toEmail, clientName, trTxnId, outcome, txnInfo = {} }) {
    txnInfo = genericAsset(txnInfo);
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const isApproved = outcome === 'approved';
    const outcomeLabel = isApproved ? '✅ Approved' : outcome === 'rejected' ? '❌ Rejected' : outcome;
    const color = isApproved ? '#10b981' : '#ef4444';
    const name = this.greetingName(clientName);

    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background-color:#1a1a2e;background:linear-gradient(135deg,#1a1a2e,#16213e);padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">⛓️ Travel Rule Outbound Automation Notice</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.6);font-size:13px">${name}</p>
  </td></tr>
  <tr><td style="padding:32px">
    <p style="color:#374151;font-size:15px;margin:0 0 20px">
      Transaction review outcome: <strong style="color:${color}">${outcomeLabel}</strong>
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"
      style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb">
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%">Amount</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e;font-weight:700">${txnInfo.amount ?? '-'} ${txnInfo.currencyCode || ''}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Sending Wallet</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${txnInfo.fromWallet || '-'}</td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Receiving Wallet</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${txnInfo.toWallet || '-'}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Fireblocks Transaction ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb">${txnInfo.txnId || '-'}</td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Sumsub TR Record ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb">${trTxnId || '-'}</td>
      </tr>
    </table>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">This is an automated email — please do not reply directly</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

    const text = [
      `${name}`,
      `Transaction review outcome: ${outcomeLabel}`,
      '',
      `Amount: ${txnInfo.amount ?? '-'} ${txnInfo.currencyCode || ''}`,
      `Sending wallet: ${txnInfo.fromWallet || '-'}`,
      `Receiving wallet: ${txnInfo.toWallet || '-'}`,
      `Fireblocks transaction ID: ${txnInfo.txnId || '-'}`,
      `Sumsub TR record ID: ${trTxnId || '-'}`,
    ].join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] Outbound Automation Transaction ${outcomeLabel}`,
      html,
      text,
    });
    console.log(`[NotificationModule] 自动化结果通知邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return info;
  }

  /**
   * 运维告警邮件：vault_account.asset.added 自动绑定流程因"该 workspace 下候选本公司客户数
   * 不是恰好1个"（0个或≥2个）而跳过自动绑定时发出，提醒运营尽快手动完成绑定——否则这个新
   * vault/地址后续产生的出金交易会因为找不到已登记客户身份，退化走匿名的通用分支1/2，而不是
   * 场景1的全自动直连流程。收件人固定是运维/合规内部邮箱（DEFAULT_NOTIFY_EMAIL），不是客户，
   * 所以不复用 formatRecipients() 的 toName 称呼逻辑，纯内部告警文案。
   * Ops alert email: sent when the vault_account.asset.added auto-bind flow skips binding because
   * the workspace's candidate company-client count isn't exactly 1 (zero or 2+), prompting ops to
   * complete the binding manually ASAP — otherwise outbound transactions from this new vault/address
   * will fall through to the generic anonymous Branch 1/2 flow instead of Scenario 1's fully
   * automated path, since no registered client identity can be found. The recipient is a fixed
   * internal ops/compliance mailbox (DEFAULT_NOTIFY_EMAIL), not a customer, so this doesn't reuse
   * formatRecipients()'s toName greeting logic — it's a plain internal alert.
   */
  async sendVaultUnboundAlertEmail({ toEmail, workspaceId, vaultAccountId, address, assetId, network, reason, candidateClientIds = [] }) {
    // 资产/网络展示用通用代码（USDT (ETH)），不展示 assetId（USDT_ERC20）
    // Show the generic code (USDT (ETH)) for the asset/network, not the assetId (USDT_ERC20)
    if (assetId) {
      const r = resolveAsset(assetId, network);
      assetId = r.currencyCode;
      network = r.cryptoChain ?? network;
    }
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const reasonLabel = reason === 'multiple_clients_for_workspace'
      ? `Ambiguous — ${candidateClientIds.length} candidate company clients are bound to this workspace (IDs: ${candidateClientIds.join(', ') || '-'})`
      : 'No company client is bound to this workspace yet';

    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background-color:#7c2d12;background:linear-gradient(135deg,#7c2d12,#b45309);padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">⚠️ New Vault/Address Not Bound to a Company Client</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.7);font-size:13px">Action needed before outbound Travel Rule submission can be automated</p>
  </td></tr>
  <tr><td style="padding:32px">
    <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">
      A new asset wallet was just added on a registered Fireblocks Workspace, but it could not be
      auto-bound to a company client (<strong>${reasonLabel}</strong>). Until this is bound manually,
      outbound transactions from this address cannot go through the fully automated Travel Rule
      submission path.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"
      style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb">
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:35%">Workspace ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;word-break:break-all">${workspaceId || '-'}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Vault Account ID</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${vaultAccountId || '-'}</td>
      </tr>
      <tr style="background:#f8fafc">
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Address</td>
        <td style="padding:10px 16px;font-size:11px;color:#374151;font-family:monospace;border-top:1px solid #e5e7eb;word-break:break-all">${address || '-'}</td>
      </tr>
      <tr>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;border-top:1px solid #e5e7eb">Asset / Network</td>
        <td style="padding:10px 16px;font-size:14px;color:#1a1a2e;font-weight:700;border-top:1px solid #e5e7eb">${assetId || '-'}${network ? ` (${network})` : ''}</td>
      </tr>
    </table>
    <p style="color:#6b7280;font-size:13px;margin:20px 0 0">
      Please go to <strong>Company Client Management</strong> and bind this vault/address to the
      correct company client as soon as possible.
    </p>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">This is an automated email — please do not reply directly</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

    const text = [
      'A new asset wallet was added on a registered Fireblocks Workspace but could not be auto-bound to a company client.',
      `Reason: ${reasonLabel}`,
      '',
      `Workspace ID: ${workspaceId || '-'}`,
      `Vault Account ID: ${vaultAccountId || '-'}`,
      `Address: ${address || '-'}`,
      `Asset / Network: ${assetId || '-'}${network ? ` (${network})` : ''}`,
      '',
      'Please bind this vault/address to the correct company client as soon as possible — until then, outbound transactions from it cannot complete automated Travel Rule submission.',
    ].join('\n');

    const info = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: '[Travel Rule] Action Needed: New Vault/Address Not Bound to a Company Client',
      html,
      text,
    });
    console.log(`[NotificationModule] Vault 未绑定告警邮件已发送 → ${toEmail} | messageId: ${info.messageId}`);
    return info;
  }

  /**
   * 内部运营/合规邮箱专用的"状态表格"邮件渲染——共享布局，5 个状态通知方法
   * （sendTrCompletionEmail 及新增的 sendTrApplication{Created,Approved,OnHold,Rejected}Email）
   * 各自只提供标题/主题色/行数据，不重复这份 HTML 骨架。收件人固定是内部配置邮箱，不是客户，
   * 所以不复用 formatRecipients() 的 toName 称呼逻辑（同 sendVaultUnboundAlertEmail）。
   *
   * 2026-08-27 修复：头部原来只写了 `background: linear-gradient(...)`，桌面版 Outlook（Word 排版
   * 引擎）不支持 CSS 渐变，会整条丢弃这个声明、露出默认白色背景——而头部标题/副标题用的是白色文字
   * （给渐变背景配色），背景一丢就变成白底白字，用户反馈多家公司 Outlook 收信后头部内容"看不见"。
   * 修法是邮件 HTML 里的标准兜底手法：先单独写一条纯色 `background-color`，再写
   * `background: linear-gradient(...)`——Outlook 认得 `background-color`，不认得渐变值的
   * `background`，会保留前者、丢弃后者；支持渐变的客户端（Gmail/Apple Mail 等）则会应用后写的
   * `background` 覆盖前面的纯色。用 gradientFrom 本身做纯色兜底，不需要每个调用方（10+ 处）
   * 各自单独再传一个纯色参数。
   *
   * Fixed 2026-08-27: the header previously only had `background: linear-gradient(...)`; desktop
   * Outlook (the Word rendering engine) doesn't support CSS gradients and drops the whole
   * declaration outright, exposing the default white background — while the header title/subtitle
   * use white text (styled for the gradient background), so once the background disappears it
   * becomes white-on-white, reported by users as header content being invisible after receiving
   * mail via several companies' Outlook. Fixed with the standard email-HTML fallback trick: write a
   * separate solid `background-color` first, then `background: linear-gradient(...)` — Outlook
   * understands `background-color` but not a gradient-valued `background`, so it keeps the former and
   * drops the latter; clients that do support gradients (Gmail, Apple Mail, etc.) apply the
   * later-declared `background`, overriding the solid one. Uses gradientFrom itself as the solid
   * fallback, so none of the 10+ call sites need to separately pass an extra solid-color parameter.
   *
   * Shared "status table" email renderer for the internal ops/compliance mailbox — the 5 status
   * notification methods (sendTrCompletionEmail and the new
   * sendTrApplication{Created,Approved,OnHold,Rejected}Email) each supply only their own
   * title/theme color/row data, without repeating this HTML skeleton. Recipient is always the fixed
   * internal mailbox, not a customer, so this doesn't reuse formatRecipients()'s toName greeting
   * logic (same as sendVaultUnboundAlertEmail).
   */
  renderStatusTableEmail({ icon, title, subtitle, gradientFrom, gradientTo, rows }) {
    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f0f2f8;font-family:system-ui,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:32px 16px">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <tr><td style="background-color:${gradientFrom};background:linear-gradient(135deg,${gradientFrom},${gradientTo});padding:28px 32px">
    <h1 style="margin:0;color:#fff;font-size:1.15rem">${icon} ${title}</h1>
    <p style="margin:6px 0 0;color:rgba(255,255,255,.7);font-size:13px">${subtitle}</p>
  </td></tr>
  <tr><td style="padding:32px">
    <table width="100%" cellpadding="0" cellspacing="0"
      style="border-radius:10px;overflow:hidden;border:1px solid #e5e7eb">
      ${rows.map(([label, value], i) => `
      <tr${i % 2 === 0 ? ' style="background:#f8fafc"' : ''}>
        <td style="padding:10px 16px;font-size:13px;color:#6b7280;font-weight:600;width:38%;${i > 0 ? 'border-top:1px solid #e5e7eb' : ''}">${label}</td>
        <td style="padding:10px 16px;font-size:13px;color:#1a1a2e;${i > 0 ? 'border-top:1px solid #e5e7eb' : ''}">${value}</td>
      </tr>`).join('')}
    </table>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:14px 32px;border-top:1px solid #e5e7eb">
    <p style="margin:0;color:#9ca3af;font-size:12px;text-align:center">This is an automated email — please do not reply directly</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
    const text = [
      `${title} — ${subtitle}`,
      '',
      ...rows.map(([label, value]) => `${label}: ${String(value).replace(/<br\/>/g, ' ').replace(/<[^>]+>/g, '')}`),
    ].join('\n');
    return { html, text };
  }

  /**
   * 出金/入金共用：从 GET /resources/kyt/txns/{id}/one 的完整交易详情里，提取 5 个状态通知邮件
   * 共有的展示行（方向/金额/链/我方客户/对手方/内部txnId/Sumsub记录ID/交易时间）。direction 未知
   * 时（如交易刚创建那一刻的详情）标签保持中性，不假设方向。
   * Shared by outbound/inbound: extracts the display rows common to all 5 status notification
   * emails (direction/amount/chain/our client/counterparty/internal txnId/Sumsub record id/txn
   * date) from the full transaction detail returned by GET /resources/kyt/txns/{id}/one. Labels stay
   * direction-neutral (not "Sender"/"Beneficiary") since these fire for both directions.
   */
  buildTrCommonRows(record) {
    const data = record?.data || {};
    const info = data.info || {};
    const applicant = data.applicant || {};
    const counterparty = data.counterparty || {};
    const applicantName = applicant.fullName || [applicant.firstName, applicant.lastName].filter(Boolean).join(' ') || '-';
    const counterpartyName = counterparty.fullName || [counterparty.firstName, counterparty.lastName].filter(Boolean).join(' ') || '-';
    // Sumsub 记录里是通用代码；个别历史记录可能还是 assetId，统一过一遍转换
    // Sumsub records hold the generic codes; a few historical ones may still carry an assetId, so everything goes through the converter
    const asset = resolveAsset(info.currencyCode, info.cryptoParams?.cryptoChain);
    const chain = asset.cryptoChain || asset.currencyCode || '-';
    return [
      ['Direction', (info.direction || '-').toUpperCase()],
      ['Amount', `${info.amount ?? '-'} ${asset.currencyCode || ''}`],
      ['Chain', chain],
      ['Our Client (Applicant)', `${applicantName}<br/><span style="font-family:monospace;font-size:11px;word-break:break-all">${applicant.paymentMethod?.accountId || '-'}</span>`],
      ['Counterparty', `${counterpartyName}<br/><span style="font-family:monospace;font-size:11px;word-break:break-all">${counterparty.paymentMethod?.accountId || '-'}</span>`],
      ['Internal Transaction ID', data.txnId || '-'],
      ['Sumsub KYT Record ID', record?.id || '-'],
      ['Transaction Date', data.txnDate || '-'],
    ];
  }

  /**
   * 出金 Travel Rule「完成通知」邮件：链上哈希成功回传/补录给 Sumsub 后发出，收件人是运营/合规
   * 内部配置的固定邮箱（见宿主项目 level-settings-service.js 的 completionNotifyEmail），不是客户。
   * record 是 Sumsub GET /resources/kyt/txns/{id}/one 返回的完整交易详情（宿主项目
   * travel-rule-service.js 的 getKytTransaction()），本方法只读取展示所需字段,不做任何业务判断
   * （是否只对出金发送、邮箱是否已配置等,由调用方 tr-completion-notify-service.js 决定）。
   *
   * Outbound Travel Rule "completion notification" email: sent once the on-chain hash has been
   * successfully synced/backfilled to Sumsub. The recipient is a fixed internal ops/compliance
   * mailbox configured by the host project (see level-settings-service.js's completionNotifyEmail),
   * not a customer. record is the full transaction detail returned by Sumsub's GET
   * /resources/kyt/txns/{id}/one (the host project's travel-rule-service.js's getKytTransaction()) —
   * this method only reads the fields needed for display and makes no business decisions itself
   * (whether to only send for outbound, whether an email is configured, etc. are decided by the
   * caller, tr-completion-notify-service.js).
   */
  async sendTrCompletionEmail({ toEmail, record }) {
    if (!this.isConfigured()) {
      console.warn('[NotificationModule] 邮件未配置,跳过发送');
      return null;
    }
    const data = record?.data || {};
    const info = data.info || {};
    const completedAt = new Date().toISOString().replace('T', ' ').replace('Z', ' UTC');
    const rows = [
      ...this.buildTrCommonRows(record),
      ['On-chain Tx Hash', info.paymentTxnId || '-'],
      ['Completed At', completedAt],
    ];
    const { html, text } = this.renderStatusTableEmail({
      icon: '✅', title: 'Outbound Travel Rule Completed',
      subtitle: 'On-chain hash has been synced to Sumsub',
      gradientFrom: '#0f766e', gradientTo: '#065f46', rows,
    });
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] Outbound Transaction Completed (${data.txnId || record?.id || 'N/A'})`,
      html, text,
    });
    console.log(`[NotificationModule] TR 完成通知邮件已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }

  /**
   * 以下 4 个方法覆盖本项目发起的每一笔 Travel Rule 申请（自动化出入金 + 手动出入金，不含 KYC
   * 等无关 KYT 事件、不含对手方主动发起的入金预检）在 Created/Approved/OnHold/Rejected 四个阶段
   * 各自的内部通知邮件，收件人同样固定是 completionNotifyEmail，不是客户。是否满足"本项目发起"
   * 这个前提、要不要发送、方向判断等业务逻辑均由宿主项目的 tr-application-notify-service.js 决定，
   * 这里只管渲染。
   *
   * The following 4 methods cover this project's every Travel Rule application (automated +
   * manual, both directions; excludes KYC-type KYT noise and counterparty-initiated inbound
   * prechecks) at each of the Created/Approved/OnHold/Rejected stages — same fixed
   * completionNotifyEmail recipient, not a customer. Whether the "initiated by this project"
   * precondition holds, whether to send, direction handling, etc. are all decided by the host
   * project's tr-application-notify-service.js; these methods only render.
   */
  async sendTrApplicationCreatedEmail({ toEmail, record }) {
    if (!this.isConfigured()) { console.warn('[NotificationModule] 邮件未配置,跳过发送'); return null; }
    const data = record?.data || {};
    const rows = [...this.buildTrCommonRows(record), ['Created At', data.txnDate || '-']];
    const { html, text } = this.renderStatusTableEmail({
      icon: '🆕', title: 'New Travel Rule Application Created',
      subtitle: 'A new Travel Rule data exchange has been submitted to Sumsub',
      gradientFrom: '#2563eb', gradientTo: '#1e3a8a', rows,
    });
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] New Application Created (${data.txnId || record?.id || 'N/A'})`,
      html, text,
    });
    console.log(`[NotificationModule] TR 创建通知邮件已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }

  async sendTrApplicationApprovedEmail({ toEmail, record }) {
    if (!this.isConfigured()) { console.warn('[NotificationModule] 邮件未配置,跳过发送'); return null; }
    const data = record?.data || {};
    const rows = this.buildTrCommonRows(record);
    const { html, text } = this.renderStatusTableEmail({
      icon: '✅', title: 'Travel Rule Application Approved',
      subtitle: 'Counterparty data exchange completed (reviewAnswer: GREEN)',
      gradientFrom: '#059669', gradientTo: '#065f46', rows,
    });
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] Application Approved (${data.txnId || record?.id || 'N/A'})`,
      html, text,
    });
    console.log(`[NotificationModule] TR 通过通知邮件已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }

  /**
   * holdReason: 命中的 onHold 规则标题列表（如"Verify undiscovered wallets as unhosted"），
   * pendingActionId: scoringResult.applicantActions[0].applicantActionId（若存在，说明客户需要
   * 完成一次钱包归属权验证之类的操作），两者均由调用方从同一份 record 里提取好传入，本方法只负责
   * 渲染成邮件里的两行。
   * holdReason: titles of the matched onHold-triggering rules (e.g. "Verify undiscovered wallets as
   * unhosted"); pendingActionId: scoringResult.applicantActions[0].applicantActionId (when present,
   * meaning the customer needs to complete something like wallet-ownership verification) — both are
   * extracted by the caller from the same record and passed in; this method only renders them as
   * two extra rows.
   */
  async sendTrApplicationOnHoldEmail({ toEmail, record, holdReason, pendingActionId }) {
    if (!this.isConfigured()) { console.warn('[NotificationModule] 邮件未配置,跳过发送'); return null; }
    const data = record?.data || {};
    const rows = [
      ...this.buildTrCommonRows(record),
      ['Hold Reason (matched rule)', holdReason || '-'],
      ['Pending Applicant Action ID', pendingActionId || '-'],
    ];
    const { html, text } = this.renderStatusTableEmail({
      icon: '⏸️', title: 'Travel Rule Application On Hold',
      subtitle: 'Flagged for manual review — action may be required',
      gradientFrom: '#d97706', gradientTo: '#92400e', rows,
    });
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] Application On Hold — Action Needed (${data.txnId || record?.id || 'N/A'})`,
      html, text,
    });
    console.log(`[NotificationModule] TR 挂起通知邮件已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }

  /**
   * Travel Rule 在 Sumsub 里进入 awaitingUser（等待用户操作）时的内部通知——只发给完成通知邮箱。邮件**只提示去 Sumsub
   * 做下一步操作**：只可以附 Sumsub 自己的链接（linkUrl，调用方保证它是 Sumsub 的链接），不放本项目的链接，也不指向
   * 本项目里的任何操作（不提卡片、按钮、管理页）。statusDescription 是 travelRuleInfo.status 的人类可读说明；context
   * 非空时在顶部加一行背景说明。
   * Internal notice when a Travel Rule enters awaitingUser in Sumsub (waiting on a user action) — sent to the completion
   * mailbox only. The email **only points the reader to Sumsub for the next step**: it may carry a Sumsub link only
   * (linkUrl — the caller guarantees it is a Sumsub link), never this project's links, and never points to any
   * operation inside this project (no cards, buttons or management pages). statusDescription is the human-readable text
   * for travelRuleInfo.status; a non-empty context adds a background row at the top.
   */
  async sendTrAwaitingUserEmail({ toEmail, record, travelRuleStatus, statusDescription, pendingActionId, linkUrl, linkKind, context }) {
    if (!this.isConfigured()) { console.warn('[NotificationModule] 邮件未配置,跳过发送'); return null; }
    const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const data = record?.data || {};
    const kindLabel = linkKind === 'walletVerification' ? 'Sumsub wallet ownership verification link' : 'Sumsub confirmation link';
    const nextStep = 'Please open this transaction in Sumsub (use the Sumsub KYT Record ID above) and complete the pending action there.'
      + (linkUrl ? ' You can also use the Sumsub link below.' : '');
    const linkCell = linkUrl
      ? `<a href="${esc(linkUrl)}" style="color:#4f6ef7;font-weight:700">${esc(kindLabel)} →</a><br/><span style="font-family:monospace;font-size:11px;word-break:break-all;color:#6b7280">${esc(linkUrl)}</span><br/><span style="font-size:11px;color:#9ca3af">Sumsub links expire (1 hour by default).</span>`
      : null;
    const rows = [
      context ? ['Context', esc(context)] : null,
      ...this.buildTrCommonRows(record),
      ['Travel Rule Status', `${esc(travelRuleStatus || '-')}${statusDescription ? `<br/><span style="color:#6b7280">${esc(statusDescription)}</span>` : ''}`],
      ['Pending Applicant Action ID', esc(pendingActionId || '-')],
      ['Next step', esc(nextStep)],
      linkCell ? ['Sumsub link', linkCell] : null,
      ['Recipients', 'This email went to the internal completion mailbox only.'],
    ].filter(Boolean);
    const { html, text } = this.renderStatusTableEmail({
      icon: '⏳', title: 'Travel Rule Awaiting User Action',
      subtitle: 'Internal notice — the next step is in Sumsub',
      gradientFrom: '#0891b2', gradientTo: '#0e7490', rows,
    });
    const textWithLink = linkUrl ? `${text}\n\nSumsub link: ${linkUrl}` : text;
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] Awaiting User Action${travelRuleStatus ? ` — ${travelRuleStatus}` : ''} (${data.txnId || record?.id || 'N/A'})`,
      html, text: textWithLink,
    });
    console.log(`[NotificationModule] TR awaitingUser 内部通知已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }

  /**
   * customerEmail: 客户自己的邮箱（若能反查到，仅用于在邮件正文里展示，不代表已经发给客户本人——
   * 本次实现不含转发功能，调用方另有安排）；rejectReason: travelRuleInfo.status 的具体值 + 人类可读
   * 描述，均由调用方从同一份 record 提取好传入。
   * customerEmail: the customer's own email if resolvable (shown in the body only — not sent to the
   * customer; forwarding is out of scope for this implementation, the caller may add that
   * separately later); rejectReason: the specific travelRuleInfo.status value plus a human-readable
   * description, both extracted by the caller from the same record.
   */
  async sendTrApplicationRejectedEmail({ toEmail, record, customerEmail, rejectReason }) {
    if (!this.isConfigured()) { console.warn('[NotificationModule] 邮件未配置,跳过发送'); return null; }
    const data = record?.data || {};
    const rows = [
      ...this.buildTrCommonRows(record),
      ['Customer Email', customerEmail || '-'],
      ['Rejection Reason (travelRuleInfo.status)', rejectReason || '-'],
    ];
    const { html, text } = this.renderStatusTableEmail({
      icon: '❌', title: 'Travel Rule Application Rejected',
      subtitle: 'Counterparty data exchange failed (reviewAnswer: RED)',
      gradientFrom: '#dc2626', gradientTo: '#7f1d1d', rows,
    });
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] Application Rejected (${data.txnId || record?.id || 'N/A'})`,
      html, text,
    });
    console.log(`[NotificationModule] TR 拒绝通知邮件已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }

  /**
   * 提交阶段本身就失败（还没拿到 kytTxnId，Sumsub 连交易记录都没建成功）的通知邮件——覆盖
   * Created/Approved/OnHold/Rejected 四个 webhook 驱动的通知永远够不到的盲区（那四个都要求先有
   * kytTxnId）。四条提交入口（手动出金/手动入金/自动化出金场景1/通用分支1、自动化入金）传入的
   * 身份/钱包信息形状各不相同（有的是完整 applicant 对象，有的只有 wallet 字符串），所以这里用
   * 扁平的字符串字段而不是 buildTrCommonRows() 期望的 Sumsub record 形状，调用方按各自实际能拿到
   * 的信息填，拿不到就留空，本方法只管展示。
   *
   * Notification for when the submission itself fails (before a kytTxnId is ever obtained — Sumsub
   * never even created a transaction record) — covers the blind spot the four webhook-driven
   * notifications (Created/Approved/OnHold/Rejected) can never reach (all four require a kytTxnId to
   * exist first). The four submission entry points (manual outbound / manual inbound / automated
   * outbound Scenario 1 & generic Branch 1 / automated inbound) each have differently-shaped
   * identity/wallet info on hand at the point of failure (some have a full applicant object, some
   * only a wallet string) — so this uses flat string fields instead of the Sumsub record shape
   * buildTrCommonRows() expects; callers fill in whatever they actually have, leaving the rest
   * blank, and this method only renders.
   */
  async sendTrSubmissionFailedEmail({
    toEmail, scenario, direction, errorMessage,
    applicantLabel, applicantWallet, counterpartyLabel, counterpartyWallet,
    amount, currencyCode, cryptoChain,
  }) {
    ({ currencyCode, cryptoChain } = genericAsset({ currencyCode, cryptoChain }));
    if (!this.isConfigured()) { console.warn('[NotificationModule] 邮件未配置,跳过发送'); return null; }
    const attemptedAt = new Date().toISOString().replace('T', ' ').replace('Z', ' UTC');
    const rows = [
      ['Flow', scenario || '-'],
      ['Direction', direction ? direction.toUpperCase() : '-'],
      ['Amount', amount != null ? `${amount} ${currencyCode || ''}` : '-'],
      ['Chain', cryptoChain || currencyCode || '-'],
      ['Our Client (Applicant)', `${applicantLabel || '-'}<br/><span style="font-family:monospace;font-size:11px;word-break:break-all">${applicantWallet || '-'}</span>`],
      ['Counterparty', `${counterpartyLabel || '-'}<br/><span style="font-family:monospace;font-size:11px;word-break:break-all">${counterpartyWallet || '-'}</span>`],
      ['Error', errorMessage || '-'],
      ['Attempted At', attemptedAt],
    ];
    const { html, text } = this.renderStatusTableEmail({
      icon: '🛑', title: 'Travel Rule Submission Failed',
      subtitle: 'Sumsub never created a transaction record for this attempt',
      gradientFrom: '#991b1b', gradientTo: '#450a0a', rows,
    });
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] Submission Failed (${scenario || 'unknown flow'})`,
      html, text,
    });
    console.log(`[NotificationModule] TR 提交失败通知邮件已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }

  /**
   * 出金/入金 Travel Rule 记录被人工取消（POST /txns/:txnId/cancel 成功）后的内部通知邮件——
   * cancelled 是 travelRuleInfo.status 的终态之一，跟 Created/Approved/OnHold/Rejected 四个
   * webhook 驱动的通知平级，但取消不是 Sumsub 推 webhook 告诉我们的，是我们自己调用取消接口后
   * 才知道的，所以由调用方（tr-routes.js 的 cancel 路由）在取消成功后直接调用，而不是走
   * handleTrWebhookPayload() 那套 webhook 分发。
   *
   * Internal notification for when an outbound/inbound Travel Rule record is manually cancelled
   * (POST /txns/:txnId/cancel succeeds) — cancelled is one of the terminal travelRuleInfo.status
   * values, on par with the four webhook-driven Created/Approved/OnHold/Rejected notifications, but
   * cancellation isn't something Sumsub pushes a webhook to tell us about — we only know because we
   * ourselves called the cancel endpoint — so the caller (the cancel route in tr-routes.js) invokes
   * this directly right after a successful cancel, rather than going through
   * handleTrWebhookPayload()'s webhook dispatch.
   */
  async sendTrApplicationCancelledEmail({ toEmail, record }) {
    if (!this.isConfigured()) { console.warn('[NotificationModule] 邮件未配置,跳过发送'); return null; }
    const data = record?.data || {};
    const rows = this.buildTrCommonRows(record);
    const { html, text } = this.renderStatusTableEmail({
      icon: '🚫', title: 'Travel Rule Application Cancelled',
      subtitle: 'Sender decided not to proceed with the on-chain transfer',
      gradientFrom: '#6b7280', gradientTo: '#374151', rows,
    });
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] Application Cancelled (${data.txnId || record?.id || 'N/A'})`,
      html, text,
    });
    console.log(`[NotificationModule] TR 取消通知邮件已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }

  /**
   * 入金：命中对手方 VASP 主动发起的 Incoming Transfer Request 预检记录，且该预检已确认归属+批准
   * → Fireblocks 交易直接放行、未经过我方冻结（宿主项目 fireblocks-transaction-service.js 的
   * action: 'inbound_precheck_released'）。2026-08-26 按用户要求新增：以往这类事件完全没有留痕——
   * 合规判定在资金到账前就已经通过 applicantKytTxnApproved webhook 完成，而"是否本项目发起"的
   * 判断要求 kytTxnId 能在本地登记表里查到，对手方发起的预检永远查不到，因而被当噪音过滤，运营
   * 无法得知已有资金落地。record（完整 Sumsub KYT 详情，GET /resources/kyt/txns/{id}/one）是否
   * 查得到都要发信——那是纯网络调用，可能失败，查不到时退回调用方（result.txnInfo）已有的字段。
   *
   * Inbound: matched a counterparty-VASP-initiated Incoming Transfer Request precheck that was
   * already ownership-confirmed + approved → the Fireblocks transaction is released outright, never
   * frozen by us (the host project's fireblocks-transaction-service.js action:
   * 'inbound_precheck_released'). Added 2026-08-26 per the user's request: previously left zero trace
   * — this compliance decision completes before funds arrive, via the applicantKytTxnApproved
   * webhook, while the "initiated by this project" check requires the kytTxnId to resolve in a local
   * registry, which a counterparty-initiated precheck never will, so it was filtered out as noise and
   * ops had no idea funds had landed. Sends regardless of whether record (the full Sumsub KYT detail
   * via GET /resources/kyt/txns/{id}/one) could be fetched — that's a plain network call and can
   * fail, falling back to whatever the caller already has on result.txnInfo when it does.
   */
  async sendTrInboundPrecheckReleasedEmail({ toEmail, record, result }) {
    if (!this.isConfigured()) { console.warn('[NotificationModule] 邮件未配置,跳过发送'); return null; }
    const ti = genericAsset(result?.txnInfo || {});
    const rows = record ? this.buildTrCommonRows(record) : [
      ['Direction', 'IN'],
      ['Amount', `${ti.amount ?? '-'} ${ti.currencyCode || ''}`],
      ['Chain', ti.cryptoChain || ti.currencyCode || '-'],
      ['From Wallet', ti.fromWallet || '-'],
      ['To Wallet (Ours)', ti.toWallet || '-'],
      ['Internal Transaction ID', ti.txnId || '-'],
      ['Sumsub KYT Record ID', result?.trTxnId || '-'],
    ];
    rows.push(['Counterparty Travel Rule Check', 'Already submitted and approved before the on-chain transfer (Incoming Transfer Request)']);
    const { html, text } = this.renderStatusTableEmail({
      icon: '📥', title: 'Inbound Deposit Released — Counterparty Travel Rule Already Verified',
      subtitle: 'Counterparty pre-submitted Travel Rule data via Sumsub; released without freezing',
      gradientFrom: '#0891b2', gradientTo: '#164e63', rows,
    });
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] Inbound Deposit Released (Precheck Verified) (${ti.txnId || result?.trTxnId || 'N/A'})`,
      html, text,
    });
    console.log(`[NotificationModule] 入金预检放行通知邮件已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }

  /**
   * 入金：命中了对手方 VASP 主动发起的预检记录，但预检未确认归属/被拒绝/仍待定，资金却仍然到账
   * ——宿主项目 fireblocks-transaction-service.js 的 action: 'inbound_precheck_mismatch'，属于
   * "不得入账"场景，已被冻结并打上 complianceFlag，需要人工尽快复核决定解冻还是没收。2026-08-26
   * 按用户要求新增：只发送通知邮件，不改变现有的冻结/合规标记逻辑本身（那部分已经在
   * fireblocks-transaction-service.js 里正确处理，这里只是把这件事告诉运营，此前完全静默）。
   *
   * Inbound: matched a counterparty-VASP-initiated precheck record, but it was
   * unconfirmed-ownership/rejected/still-pending, and the funds arrived anyway — the host project's
   * fireblocks-transaction-service.js action: 'inbound_precheck_mismatch', a "must not be credited"
   * scenario that's already been frozen and flagged with complianceFlag, needing prompt manual review
   * to decide whether to unfreeze or forfeit. Added 2026-08-26 per the user's request: sends a
   * notification email only, without changing the existing freeze/compliance-flag logic itself (that
   * part is already handled correctly in fireblocks-transaction-service.js — this just tells ops
   * about it, which was previously silent).
   */
  async sendTrInboundPrecheckComplianceReviewEmail({ toEmail, record, result }) {
    if (!this.isConfigured()) { console.warn('[NotificationModule] 邮件未配置,跳过发送'); return null; }
    const ti = genericAsset(result?.txnInfo || {});
    const rows = record ? this.buildTrCommonRows(record) : [
      ['Direction', 'IN'],
      ['Amount', `${ti.amount ?? '-'} ${ti.currencyCode || ''}`],
      ['Chain', ti.cryptoChain || ti.currencyCode || '-'],
      ['From Wallet', ti.fromWallet || '-'],
      ['To Wallet (Ours)', ti.toWallet || '-'],
      ['Internal Transaction ID', ti.txnId || '-'],
      ['Sumsub KYT Record ID', result?.trTxnId || '-'],
    ];
    rows.push(['Precheck Outcome', result?.trStatus || '-']);
    rows.push(['Frozen', result?.frozen ? 'Yes — pending manual review' : 'No']);
    const { html, text } = this.renderStatusTableEmail({
      icon: '🚨', title: 'Inbound Deposit — Compliance Review Required',
      subtitle: 'Funds arrived despite an unconfirmed/rejected/pending counterparty Travel Rule precheck',
      gradientFrom: '#b91c1c', gradientTo: '#450a0a', rows,
    });
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: `[Travel Rule] Inbound Deposit Needs Compliance Review (${ti.txnId || result?.trTxnId || 'N/A'})`,
      html, text,
    });
    console.log(`[NotificationModule] 入金预检合规复核通知邮件已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }

  /**
   * Level 配置页"完成通知邮箱"字段旁边的测试发信——在正式保存前，先确认这个地址真的能收到、
   * 用的是哪种邮件模式投递（跟其它 5 个状态通知邮件走的是完全同一套 mailer 选择逻辑，见宿主项目
   * notification-service.js 的 pickModule()，不是另开一条独立通道，所以测试结果才能真实反映
   * "真的发信时会发生什么"）。mailModeLabel 由调用方（宿主项目）算好传入——具体是 mailtrap 还是
   * real（+real 下走 smtp/graph 哪一种）属于宿主项目 mail-settings-service.js 的运行时开关，
   * 这个模块本身不感知。
   *
   * Test send for the "completion notify email" field on the Level Config page — before actually
   * saving, confirms the address really can receive mail, and which mail mode delivered it (goes
   * through the exact same mailer-selection logic as the other 5 status notification emails, see the
   * host project's pickModule() in notification-service.js — not a separate channel — so the test
   * result genuinely reflects "what happens on a real send"). mailModeLabel is computed and passed in
   * by the caller (the host project) — which mode (mailtrap vs real, and real's smtp/graph choice) is
   * a runtime toggle owned by the host project's mail-settings-service.js; this module has no
   * awareness of it itself.
   */
  async sendLevelSettingsTestEmail({ toEmail, kycLevelIndividual, kycLevelCompany, trLevelNames, mailModeLabel }) {
    if (!this.isConfigured()) { console.warn('[NotificationModule] 邮件未配置,跳过发送'); return null; }
    const sentAt = new Date().toISOString().replace('T', ' ').replace('Z', ' UTC');
    const rows = [
      ['Mail Delivery Mode', mailModeLabel || '-'],
      ['kycLevelIndividual', kycLevelIndividual || '-'],
      ['kycLevelCompany', kycLevelCompany || '-'],
      ['TR Level Candidates', (Array.isArray(trLevelNames) ? trLevelNames : []).join(', ') || '-'],
      ['Completion Notify Email (this field)', toEmail],
      ['Sent At', sentAt],
    ];
    const { html, text } = this.renderStatusTableEmail({
      icon: '🧪', title: 'Level Settings — Test Email',
      subtitle: 'Confirms this mailbox and the currently active mail delivery mode both work',
      gradientFrom: '#4338ca', gradientTo: '#312e81', rows,
    });
    const mailInfo = await this.getMailer().sendMail({
      from: `"${this.config.fromName || 'Travel Rule System'}" <${this.config.fromAddress || 'noreply@example.com'}>`,
      to: this.formatRecipients(toEmail),
      subject: '[Travel Rule] Level Settings Test Email',
      html, text,
    });
    console.log(`[NotificationModule] Level 配置测试邮件已发送 → ${toEmail} | messageId: ${mailInfo.messageId}`);
    return mailInfo;
  }
}

module.exports = { NotificationService };
