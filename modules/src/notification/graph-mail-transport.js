'use strict';
/**
 * Microsoft Graph API 发信 transport——公司 M365 租户禁用 SMTP AUTH 后的替代方案。
 * 对外只暴露 isConfigured()/sendMail({from,to,subject,html}) 两个方法，形状与 nodemailer 的
 * transporter 对齐，供 notification.service.js 的 getMailer() 在两者间无缝切换，四个
 * send*Email() 业务方法完全不需要感知底层走的是 SMTP 还是 Graph。
 *
 * 认证：OAuth2 client credentials flow（app-only，无交互式用户），用 @azure/msal-node 的
 * ConfidentialClientApplication 换取 access token——该类内置了 token 缓存/过期判断，
 * acquireTokenByClientCredential() 每次调用会自动判断是否需要真的发一次网络请求，不需要在这里
 * 自己再实现一层缓存。
 *
 * 权限要求：Azure AD App Registration 需要 Graph 的 Mail.Send 应用程序权限（需管理员同意）。
 * 强烈建议公司 IT 用 Exchange Online PowerShell 的 New-ApplicationAccessPolicy 把这个 App 的
 * Mail.Send 范围限定在 senderMailbox 这一个邮箱上——默认情况下 app-only 的 Mail.Send 可以冒充
 * 租户里任意一个邮箱发信，不加限制的话权限范围过大。
 *
 * 已知局限：POST /users/{id}/sendMail 成功时返回 204 No Content，不会同步给出真正的 message
 * id（要拿到真实 id 得改用"先建草稿再发送"的两步式接口，多一次网络往返）。项目里 messageId
 * 只用于日志展示 + 個别调用方原样透传返回值，不参与任何后续按 id 匹配的逻辑（已确认），所以这里
 * 用一个本地生成的占位 id，不做两步式调用。
 *
 * Microsoft Graph API mail-sending transport — the replacement once a company M365 tenant disables
 * SMTP AUTH. Only exposes isConfigured()/sendMail({from,to,subject,html}), shaped to match
 * nodemailer's transporter so notification.service.js's getMailer() can switch between the two
 * seamlessly; none of the four send*Email() business methods need any awareness of whether SMTP or
 * Graph is used underneath.
 *
 * Auth: OAuth2 client credentials flow (app-only, no interactive user), using
 * @azure/msal-node's ConfidentialClientApplication to acquire an access token — that class has
 * built-in token caching/expiry handling, so acquireTokenByClientCredential() automatically decides
 * whether a real network call is needed on each invocation; no separate caching layer is implemented
 * here.
 *
 * Permission requirement: the Azure AD App Registration needs Graph's Mail.Send application
 * permission (requires admin consent). Strongly recommend company IT scope this app's Mail.Send down
 * to just the senderMailbox via Exchange Online PowerShell's New-ApplicationAccessPolicy — by
 * default, app-only Mail.Send can send as any mailbox in the tenant, an overly broad blast radius if
 * left unrestricted.
 *
 * Known limitation: POST /users/{id}/sendMail returns 204 No Content on success, with no real
 * message id synchronously available (getting one requires the two-step "create a draft, then send
 * it" API instead, an extra round trip). In this project, messageId is only used for a log line plus
 * passed through as-is by a couple of callers, never matched against anything downstream by id
 * (confirmed) — so a locally generated placeholder id is used here instead of the two-step call.
 */
const axios = require('axios');
const { ConfidentialClientApplication } = require('@azure/msal-node');

const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';

class GraphMailTransport {
  /** @param {{tenantId,clientId,clientSecret,senderMailbox}} config */
  constructor(config = {}) {
    this.config = config;
    this._msalApp = null;
  }

  isConfigured() {
    return !!(this.config.tenantId && this.config.clientId && this.config.clientSecret && this.config.senderMailbox);
  }

  _getMsalApp() {
    if (!this._msalApp) {
      this._msalApp = new ConfidentialClientApplication({
        auth: {
          clientId: this.config.clientId,
          authority: `https://login.microsoftonline.com/${this.config.tenantId}`,
          clientSecret: this.config.clientSecret,
        },
      });
    }
    return this._msalApp;
  }

  async _getAccessToken() {
    const result = await this._getMsalApp().acquireTokenByClientCredential({ scopes: [GRAPH_SCOPE] });
    if (!result?.accessToken) throw new Error('[GraphMailTransport] 未能获取 access token（Mail.Send 权限可能未生效或管理员同意未通过）');
    return result.accessToken;
  }

  /**
   * 把 nodemailer 风格的 `to` 头（"Name" <a@x.com>, "Name" <b@x.com> 或裸地址逗号列表）转换成
   * Graph 要求的 toRecipients 数组。这里只提取邮箱地址、丢弃显示名——Graph 的 toRecipients 只需要
   * address 字段即可送达，显示名对于收件人是否收到邮件没有影响（大多数邮件客户端对通讯录里已有
   * 的联系人会自动显示其名字，未收录的就显示裸地址，这是邮件客户端的行为，不是发送方能控制的），
   * 不值得为了保留显示名去写一个"引号内逗号不算分隔符"的复杂解析器。
   * Converts a nodemailer-style `to` header ("Name" <a@x.com>, "Name" <b@x.com>, or a bare
   * comma-separated address list) into the toRecipients array Graph requires. Only email addresses
   * are extracted here — display names are dropped, since Graph's toRecipients only needs the
   * address field to deliver, and the display name has no bearing on whether the recipient receives
   * it (most mail clients show the recipient's own contact name if it's in their address book, or the
   * bare address otherwise — client-side behavior, not something the sender controls) — not worth a
   * "comma inside quotes isn't a separator" parser just to preserve it.
   */
  static parseRecipients(toHeader) {
    const matches = String(toHeader || '').match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) || [];
    return matches.map(address => ({ emailAddress: { address } }));
  }

  async sendMail({ to, subject, html }) {
    const toRecipients = GraphMailTransport.parseRecipients(to);
    if (!toRecipients.length) throw new Error(`[GraphMailTransport] 无法从 to 中解析出邮箱地址: ${to}`);

    const accessToken = await this._getAccessToken();
    const mailbox = encodeURIComponent(this.config.senderMailbox);

    await axios.post(
      `https://graph.microsoft.com/v1.0/users/${mailbox}/sendMail`,
      {
        message: {
          subject,
          body: { contentType: 'HTML', content: html },
          toRecipients,
        },
        saveToSentItems: true,
      },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );

    // 见文件头注释：Graph 的 sendMail 端点成功时是 204 No Content，没有真实 messageId 可用
    // See the file header comment: Graph's sendMail endpoint returns 204 No Content on success, no real messageId is available
    return { messageId: `graph-${Date.now()}` };
  }
}

module.exports = { GraphMailTransport };
