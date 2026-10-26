'use strict';
/**
 * 对手方确认请求：新条目缺 client_notify_email 时，给关联的本公司客户发确认提醒邮件，邮件里带一个
 * 仅限该条记录的 token 链接；客户在免登录页面补全身份信息 + 对方通知邮箱，提交后条目自动变为
 * 「已确认」（status='active'）。设计见 docs/superpowers/specs/2026-10-16-counterparty-confirm-link-design.md。
 *
 * Counterparty confirm requests: when a new entry lacks client_notify_email, a confirmation reminder
 * email goes to the linked company client, carrying a token link scoped to that single record; the
 * client completes the identity + counterparty notification email on a login-free page, and on
 * submission the entry automatically becomes "confirmed" (status='active'). See
 * docs/superpowers/specs/2026-10-16-counterparty-confirm-link-design.md for the design.
 *
 * 安全要点 / Security notes:
 *   - token 32 字节随机数，库里只存 SHA-256（泄露数据库也还原不出链接）
 *   - 公开接口只能经 token 读写那一条记录，返回视图只含白名单字段（见 buildPublicView）
 *   - 提交用「原子占位」：UPDATE ... WHERE submitted_at IS NULL AND expires_at > NOW()，
 *     并发重复提交只有一个能成功
 *   - token 无效 / 过期 / 已提交对外统一给出区分度尽量低的结果（由路由层映射成通用响应）
 */
const crypto = require('crypto');
const config = require('../config');
const dbClient = require('./db-client');
const notify = require('./notification-service');
const levelSettings = require('./level-settings-service');
const companyClientPersist = require('./company-client-persistence-service');
const directoryService = require('./counterparty-directory-service');

const DEFAULT_TTL_DAYS = 7;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 校验失败：消息可以直接展示给填表的客户 / A validation failure whose message can be shown to the person filling the form */
class ConfirmValidationError extends Error {}

function ttlDays() {
  const n = parseInt(process.env.CONFIRM_LINK_TTL_DAYS, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TTL_DAYS;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** @returns {{token:string, tokenHash:string}} token 明文只用于拼进邮件链接，不落库 / the plaintext token only goes into the email link, never stored */
function generateToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, tokenHash: hashToken(token) };
}

function buildLink(token) {
  const base = String(config.app.baseUrl || '').replace(/\/+$/, '');
  return `${base}/counterparty-confirm.html?token=${encodeURIComponent(token)}`;
}

/**
 * 校验并规整客户提交的内容（纯函数）。只接受白名单字段：类型、身份（个人名/姓、公司全称，均可带英文名）、
 * 公司 CEO（选填，名/姓需成对）、VASP ID（选填）、externalUserId（选填）、对方通知邮箱。
 * 确认的必填项：邮箱 + 身份信息（个人：名/姓；公司：公司全称）。Workspace / 关联客户 / 备注 / 状态等
 * 内部字段不在白名单里，即使被夹带在请求里也会被忽略。
 * Validates and normalizes the client's submission (a pure function). Only whitelisted fields are accepted:
 * type, identity (individual first/last name, company full name, each with an optional English name), the
 * company CEO (optional, first/last must come as a pair), VASP ID (optional), externalUserId (optional) and
 * the counterparty notification email. Confirming requires the email + identity (individual: first/last
 * name; company: full name). Internal fields — Workspace / linked client / notes / status — are not on the
 * whitelist and are ignored even if smuggled into the request.
 */
function validateSubmission(body = {}) {
  const trim = v => (typeof v === 'string' ? v.trim() : '');
  const type = body.counterpartyType === 'company' ? 'company' : 'individual';
  const email = trim(body.clientNotifyEmail);
  if (!email) throw new ConfirmValidationError('Please enter the notification email.');
  if (!EMAIL_RE.test(email) || email.length > 255) throw new ConfirmValidationError('The notification email is not a valid email address.');

  let info;
  let ceoInfo = null;
  if (type === 'company') {
    const fullName = trim(body.fullName);
    if (!fullName) throw new ConfirmValidationError('Please enter the company full name.');
    info = { fullName };
    const fullNameEn = trim(body.fullNameEn);
    if (fullNameEn) info.fullNameEn = fullNameEn;

    // CEO 选填；填了任意一个就要求名/姓都填。形态与地址簿一致（nameType 固定 birthName，英文名缺省用原名）
    // CEO is optional; filling either name requires both. Same shape as the directory's (nameType fixed to
    // birthName, English names default to the original names)
    const ceoFirst = trim(body.ceoFirstName);
    const ceoLast = trim(body.ceoLastName);
    if (ceoFirst || ceoLast) {
      if (!ceoFirst || !ceoLast) throw new ConfirmValidationError('Please enter both the CEO first name and last name, or leave both empty.');
      ceoInfo = {
        firstName: ceoFirst, firstNameEn: trim(body.ceoFirstNameEn) || ceoFirst,
        lastName: ceoLast, lastNameEn: trim(body.ceoLastNameEn) || ceoLast,
        nameType: 'birthName',
      };
    }
  } else {
    const firstName = trim(body.firstName);
    const lastName = trim(body.lastName);
    if (!firstName || !lastName) throw new ConfirmValidationError('Please enter both first name and last name.');
    info = { firstName, lastName };
    const firstNameEn = trim(body.firstNameEn);
    const lastNameEn = trim(body.lastNameEn);
    if (firstNameEn) info.firstNameEn = firstNameEn;
    if (lastNameEn) info.lastNameEn = lastNameEn;
  }
  // 关联本公司客户：未提供（undefined）= 保持原样；空 = 取消关联；否则必须是正整数 id。
  // 是否真的在可选范围内由 submit() 查库后校验（这里是纯函数，不碰数据库）。
  // Linked company client: omitted (undefined) = leave as is; empty = unlink; otherwise a positive integer id.
  // Whether it's actually among the selectable clients is checked by submit() against the DB (this is pure, no DB).
  let companyClientId;
  if (body.companyClientId !== undefined) {
    // 只接受字符串 / 数字 / null：数组、对象等经 String() 会变成空串或 "[object Object]"，必须先挡掉
    // Only string / number / null: arrays, objects etc. would stringify to '' or "[object Object]" — block them first
    const t = typeof body.companyClientId;
    if (body.companyClientId !== null && t !== 'string' && t !== 'number') throw new ConfirmValidationError('Please choose a valid company client.');
    const raw = body.companyClientId === null ? '' : String(body.companyClientId).trim();
    if (raw === '') companyClientId = null;
    else if (/^[1-9][0-9]{0,9}$/.test(raw)) companyClientId = parseInt(raw, 10);
    else throw new ConfirmValidationError('Please choose a valid company client.');
  }
  const vaspInternalId = trim(body.vaspInternalId) || null;
  const externalUserId = trim(body.externalUserId) || null;
  if (vaspInternalId && vaspInternalId.length > 64) throw new ConfirmValidationError('The VASP ID is too long.');
  if (externalUserId && externalUserId.length > 255) throw new ConfirmValidationError('The external user ID is too long.');
  const longest = [...Object.values(info), ...(ceoInfo ? Object.values(ceoInfo) : [])].some(val => String(val).length > 255);
  if (longest) throw new ConfirmValidationError('One of the values is too long.');

  return { counterpartyType: type, counterpartyInfo: info, ceoInfo, vaspInternalId, externalUserId, clientNotifyEmail: email, companyClientId };
}

/**
 * 决定白名单相关邮件发给谁、每封带什么顶部提示（纯函数，不碰数据库/网络）。收件人用客户的「白名单管理邮箱」
 * whitelist_notify_email（不是 notify_email，也不回退到它）：
 *   - 客户配了白名单管理邮箱：发给它；opsEmail（完成通知邮箱）另发一份抄送，提示已发给谁
 *   - 没有客户 / 客户没配白名单管理邮箱：只发 opsEmail，ACTION NEEDED 提示（需人工转发）
 *   - 都没有：空数组
 * Decides who gets the whitelist-related email and what banner each carries (a pure function — no DB/network).
 * The recipient is the client's "whitelist management email" whitelist_notify_email (not notify_email, and no
 * fallback to it):
 *   - Client has a whitelist management email: sent to it; opsEmail (the completion mailbox) gets a separate copy noting who it went to
 *   - No client / client has no whitelist management email: opsEmail only, with an ACTION NEEDED banner (must be forwarded manually)
 *   - Neither: empty array
 */
function decideConfirmDeliveries({ client, opsEmail, walletAddress, kind = 'link' }) {
  // kind：'link' = 带确认链接的邮件；'notice' = 入金陌生发送方的「请先建白名单」通知（没有链接）；'result' = 冲突处理结果
  // 告知（没有链接）；只影响提示条措辞
  // kind: 'link' = the email carrying a confirmation link; 'notice' = the inbound unknown-sender "create a
  // whitelist first" notice (no link); 'result' = the conflict-resolution result notification (no link) —
  // only changes the banner wording
  const what = kind === 'notice' ? 'notice' : kind === 'result' ? 'result notification' : 'confirmation link';
  const clientEmail = (client?.whitelist_notify_email || '').trim() || null;
  const clientName = client?.company_info?.companyName || undefined;
  const ops = (opsEmail || '').trim() || null;
  const deliveries = [];
  if (clientEmail) {
    deliveries.push({ toEmail: clientEmail, toName: clientName, role: 'client' });
    if (ops && ops.toLowerCase() !== clientEmail.toLowerCase()) {
      deliveries.push({
        toEmail: ops, toName: clientName, role: 'internal-copy',
        noticeText: `Internal copy — this ${what} was also sent to the client at ${clientEmail}.`,
      });
    }
  } else if (ops) {
    const why = client
      ? `The linked company client (${clientName || `#${client.id}`}) has no whitelist management email configured.`
      : `This entry is not linked to any company client.`;
    deliveries.push({
      toEmail: ops, toName: clientName, role: 'internal-copy',
      noticeText: `ACTION NEEDED: ${why} The ${what} for wallet ${walletAddress} was NOT sent to any client — please forward it to the right person manually.`,
    });
  }
  return deliveries;
}

const REASON_TEXT = {
  whitelist_added: 'A new whitelisted wallet address was added to your Fireblocks workspace.',
  inbound_discovered: 'A deposit arrived from a sender address that is not yet registered in our counterparty directory.',
  whitelist_conflict: 'A new whitelisted wallet was added for an address and asset that is already registered in your workspace. Only one set of details can be kept for the same address.',
};

/**
 * 为一个新条目创建确认请求并发送邮件。幂等：同一条目只会创建 / 发送一次（entry_id UNIQUE）。
 * 绝不抛出——这是挂在 webhook 主流程上的附加通知，任何失败都不能影响主流程。
 * Creates a confirm request for a new entry and sends the emails. Idempotent: one request / send
 * per entry (entry_id is UNIQUE). Never throws — it's an add-on notification hanging off a webhook's
 * main flow, and no failure here may affect that flow.
 *
 * @param {object} entry  directory 行（需含 id / wallet_address / client_notify_email / company_client_id）
 * @param {'whitelist_added'|'inbound_discovered'} reason
 */
async function requestConfirmation(entry, reason) {
  try {
    if (!dbClient.isConfigured() || !entry?.id) return { action: 'skipped', reason: 'no_db_or_entry' };
    if (entry.status === 'superseded') return { action: 'skipped', reason: 'superseded' };
    // 冲突确认要把新旧信息摆给客户选，即使条目已有邮箱也要发；普通确认只在缺邮箱时才发
    // A conflict confirmation puts old and new details in front of the client, so it goes out even if the
    // entry already has an email; a normal confirmation is only sent when the email is missing
    if (entry.client_notify_email && reason !== 'whitelist_conflict') return { action: 'skipped', reason: 'already_has_email' };

    const client = entry.company_client_id ? await companyClientPersist.getClient(entry.company_client_id) : null;
    const opsEmail = await levelSettings.getCompletionNotifyEmail();
    const deliveries = decideConfirmDeliveries({ client, opsEmail, walletAddress: entry.wallet_address });
    if (!deliveries.length) {
      console.warn(`[Counterparty Confirm] 无任何可用收件人（无客户邮箱、也未配置完成通知邮箱），未发送确认邮件 (entryId=${entry.id})`);
      return { action: 'skipped', reason: 'no_recipient' };
    }

    const { token, tokenHash } = generateToken();
    const inserted = await dbClient.query(
      `INSERT INTO counterparty_confirm_requests (entry_id, token_hash, expires_at)
       VALUES ($1, $2, NOW() + ($3 || ' days')::interval)
       ON CONFLICT (entry_id) DO NOTHING
       RETURNING id`,
      [entry.id, tokenHash, String(ttlDays())]
    );
    if (!inserted.rows[0]) return { action: 'skipped', reason: 'already_requested' };
    const requestId = inserted.rows[0].id;

    const link = buildLink(token);
    const info = entry.counterparty_info || {};
    const identity = entry.counterparty_type === 'company'
      ? info.fullName
      : [info.firstName, info.lastName].filter(Boolean).join(' ');
    const entryInfo = {
      walletAddress: entry.wallet_address, walletName: entry.label || null,
      currencyCode: entry.currency_code || null, cryptoChain: entry.crypto_chain || null,
      identity: identity || null, reasonText: REASON_TEXT[reason] || REASON_TEXT.whitelist_added,
    };
    if (reason === 'whitelist_conflict') {
      const old = await loadConflictOld(entry);
      if (old) entryInfo.conflict = { existingIdentity: displayIdentity(old), latestIdentity: identity || null, existingEmail: old.client_notify_email || null };
    }

    const errors = [];
    const sentTo = [];
    for (const d of deliveries) {
      try {
        await notify.sendCounterpartyConfirmEmail({ toEmail: d.toEmail, toName: d.toName, link, entryInfo, noticeText: d.noticeText });
        sentTo.push(d.toEmail);
      } catch (e) {
        const msg = e?.response?.data || e.message;
        errors.push(`${d.toEmail}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
        console.error(`[Counterparty Confirm] 确认邮件发送失败 (entryId=${entry.id}, to=${d.toEmail}):`, msg);
      }
    }
    await dbClient.query(
      `UPDATE counterparty_confirm_requests SET sent_to = $2, email_error = $3 WHERE id = $1`,
      [requestId, sentTo.join(', ') || null, errors.join('; ') || null]
    ).catch(e => console.warn('[Counterparty Confirm] 记录发送结果失败:', e.message));

    console.log(`[Counterparty Confirm] 确认请求已创建 (entryId=${entry.id}, reason=${reason}, sentTo=${sentTo.join(', ') || '-'}, errors=${errors.length})`);
    return { action: 'requested', requestId, sentTo, errors };
  } catch (e) {
    console.warn(`[Counterparty Confirm] requestConfirmation 失败 (entryId=${entry?.id}):`, e.message);
    return { action: 'error', error: e.message };
  }
}

/** 人读的身份名称（公司全称 / 个人「名 姓」），没有则 null / A human-readable identity (company full name / individual "first last"), or null */
function displayIdentity(row) {
  const info = row?.counterparty_info || {};
  const name = row?.counterparty_type === 'company' ? info.fullName : [info.firstName, info.lastName].filter(Boolean).join(' ');
  return (name || '').trim() || null;
}

/**
 * 冲突时确认页左侧「现有信息」的对外视图（纯函数）：只含身份和联系信息，不含钱包、客户、备注等内部字段。
 * The public view of the "existing information" side of a conflict (pure): identity and contact details
 * only — no wallet, client, notes or other internal fields.
 */
function buildConflictView(oldRow) {
  const v = buildPublicView(oldRow);
  return {
    counterpartyType: v.counterpartyType, identity: displayIdentity(oldRow),
    firstName: v.firstName, lastName: v.lastName, firstNameEn: v.firstNameEn, lastNameEn: v.lastNameEn,
    fullName: v.fullName, fullNameEn: v.fullNameEn,
    ceoFirstName: v.ceoFirstName, ceoLastName: v.ceoLastName,
    vaspInternalId: v.vaspInternalId, externalUserId: v.externalUserId, clientNotifyEmail: v.clientNotifyEmail,
  };
}

/**
 * 该条目当前处于冲突待决吗：新条目指向一个仍然存在、已确认的旧条目。旧条目已被删除或不再有效时按普通确认处理。
 * Is this entry awaiting a conflict decision: the new entry points at an old entry that still exists and is
 * confirmed. If the old entry was deleted or is no longer valid, it falls back to a normal confirmation.
 */
async function loadConflictOld(row) {
  if (!row?.conflict_entry_id) return null;
  const old = await directoryService.getEntry(row.conflict_entry_id);
  return old && old.status === 'active' ? old : null;
}

/**
 * 新白名单条目的通知邮箱已自动沿用同白名单名称下的记录之后，给本公司客户发一封**告知**邮件（没有确认链接，不需要操作），
 * 并抄送完成通知邮箱；没有客户或客户没配邮箱时只发完成通知邮箱并带 ACTION NEEDED 提示。邮件里写明如有修改请登录
 * Counterparty Management 页面（/counterparties.html）更改。绝不抛出——它挂在 webhook 主流程之后。
 * After a new whitelist entry's notification email was reused automatically from the records under the same
 * whitelist name, sends the company client an **informational** email (no confirmation link, no action needed),
 * with a copy to the completion mailbox; with no client or no client email, the completion mailbox alone with an
 * ACTION NEEDED banner. The email says to sign in to the Counterparty Management page (/counterparties.html) for
 * changes. Never throws — it hangs off the webhook's main flow.
 * @param {object} entry   已填入邮箱的地址簿行 / the directory row with the email already filled in
 * @param {number|null} clientId  收件的本公司客户 id（按事件所属 workspace 解析）/ the recipient company client id (resolved from the event's workspace)
 */
async function notifyAutoFilled(entry, clientId) {
  try {
    if (!dbClient.isConfigured() || !entry?.id) return { action: 'skipped', reason: 'no_db_or_entry' };
    const client = clientId ? await companyClientPersist.getClient(clientId) : null;
    const opsEmail = await levelSettings.getCompletionNotifyEmail();
    const deliveries = decideConfirmDeliveries({ client, opsEmail, walletAddress: entry.wallet_address, kind: 'notice' });
    if (!deliveries.length) {
      console.warn(`[Counterparty Confirm] 无任何可用收件人，未发送自动沿用邮箱的告知邮件 (entryId=${entry.id})`);
      return { action: 'skipped', reason: 'no_recipient' };
    }
    const entryInfo = {
      walletAddress: entry.wallet_address, walletName: entry.label || null,
      currencyCode: entry.currency_code || null, cryptoChain: entry.crypto_chain || null,
      identity: displayIdentity(entry), notifyEmail: entry.client_notify_email,
    };
    const pageUrl = `${String(config.app.baseUrl || '').replace(/\/+$/, '')}/counterparties.html`;
    let sent = 0;
    for (const d of deliveries) {
      try {
        await notify.sendWhitelistAutoFilledEmail({ toEmail: d.toEmail, toName: d.toName, entryInfo, pageUrl, noticeText: d.noticeText });
        sent++;
      } catch (e) {
        console.error(`[Counterparty Confirm] 自动沿用邮箱告知邮件发送失败 (entryId=${entry.id}, to=${d.toEmail}):`, e?.response?.data || e.message);
      }
    }
    console.log(`[Counterparty Confirm] 自动沿用邮箱告知邮件已发送 (entryId=${entry.id}, sent=${sent}/${deliveries.length})`);
    return { action: 'notified', sent };
  } catch (e) {
    console.warn(`[Counterparty Confirm] notifyAutoFilled 失败 (entryId=${entry?.id}):`, e.message);
    return { action: 'error', error: e.message };
  }
}

/** 把 wallet_id（"EXTERNAL_WALLET:<id>"）拆成给人看的钱包类型 + 纯 id / Splits wallet_id ("EXTERNAL_WALLET:<id>") into a human-readable wallet type + the bare id */
function describeWalletId(walletId) {
  const raw = String(walletId || '');
  const i = raw.indexOf(':');
  if (i < 0) return { walletType: null, walletId: raw || null };
  const type = raw.slice(0, i);
  return {
    walletType: type === 'EXTERNAL_WALLET' ? 'External wallet' : type === 'INTERNAL_WALLET' ? 'Internal wallet' : type,
    walletId: raw.slice(i + 1) || null,
  };
}

/**
 * 客户在确认页处理完「同一钱包不同信息」（使用最新 / 保留，不论选哪个）之后，给对应本公司客户的白名单管理邮箱发一封英文
 * 结果告知（抄送完成通知邮箱）：写明这个地址 + 资产现在绑定的信息，并请客户到源钱包系统（Fireblocks）手动删除被舍弃（superseded）
 * 的那个白名单地址——选「保留现有」时是新加的那条，选「使用最新」时是原来的旧那条；系统不替客户删 Fireblocks 里的任何东西。
 * 客户删除后 removed 事件按 wallet_id 精确删除墓碑，不会误伤生效的那条。没有客户 / 客户没配白名单管理邮箱时只发完成通知邮箱并带 ACTION NEEDED。绝不抛出。
 * After the client has handled "different details for the same wallet" on the confirm page (use the latest or keep —
 * whichever they chose), sends the linked company client's whitelist management email an English result
 * notification (with a copy to the completion mailbox): the details this address + asset is now bound to, and a
 * request to manually delete the retired (superseded) whitelist address from the source wallet system (Fireblocks)
 * — the newly added one on "keep", the previous one on "use the latest"; the system never deletes anything in
 * Fireblocks for the client. Once the client deletes it, the removed event deletes the tombstone by exact wallet_id,
 * so the entry in force is never touched. With no client / no whitelist management email, only the completion
 * mailbox gets it, with an ACTION NEEDED banner. Never throws.
 * @param {object} p  { outcome:'replaced'|'kept', superseded: 被舍弃的条目行（keep=新条目 / 使用最新=旧条目）, bound: 现在生效的条目行, clientId }
 */
async function notifyConflictResolved({ outcome, superseded, bound, clientId }) {
  try {
    if (!dbClient.isConfigured() || !superseded?.id || !bound?.id) return { action: 'skipped', reason: 'no_db_or_entry' };
    const client = clientId ? await companyClientPersist.getClient(clientId) : null;
    const opsEmail = await levelSettings.getCompletionNotifyEmail();
    const deliveries = decideConfirmDeliveries({ client, opsEmail, walletAddress: bound.wallet_address, kind: 'result' });
    if (!deliveries.length) {
      console.warn(`[Counterparty Confirm] 无任何可用收件人，未发送冲突处理结果告知邮件 (entryId=${superseded.id})`);
      return { action: 'skipped', reason: 'no_recipient' };
    }
    const dupWallet = describeWalletId(superseded.wallet_id);
    const entryInfo = {
      walletAddress: bound.wallet_address, currencyCode: bound.currency_code || null, cryptoChain: bound.crypto_chain || null,
      outcome,
      bound: {
        identity: displayIdentity(bound), type: bound.counterparty_type || null, notifyEmail: bound.client_notify_email || null,
        vaspInternalId: bound.vasp_internal_id || null, externalUserId: bound.external_user_id || null,
      },
      // 被舍弃的条目没有 Fireblocks 钱包（例如人工录入的旧记录）时，没有东西可让客户删除
      // When the retired entry has no Fireblocks wallet (e.g. a manually entered old record) there is nothing for the client to delete
      duplicate: dupWallet.walletId ? { name: superseded.label || null, walletId: dupWallet.walletId, walletType: dupWallet.walletType } : null,
    };
    let sent = 0;
    for (const d of deliveries) {
      try {
        await notify.sendConflictResolvedEmail({ toEmail: d.toEmail, toName: d.toName, entryInfo, noticeText: d.noticeText });
        sent++;
      } catch (e) {
        console.error(`[Counterparty Confirm] 冲突处理结果告知邮件发送失败 (entryId=${superseded.id}, to=${d.toEmail}):`, e?.response?.data || e.message);
      }
    }
    console.log(`[Counterparty Confirm] 冲突处理结果告知邮件已发送 (entryId=${superseded.id}, outcome=${outcome}, sent=${sent}/${deliveries.length})`);
    return { action: 'notified', sent };
  } catch (e) {
    console.warn(`[Counterparty Confirm] notifyConflictResolved 失败 (entryId=${superseded?.id}):`, e.message);
    return { action: 'error', error: e.message };
  }
}

/** 对外视图：只含白名单字段，绝不带 applicant_id / client_id / wallet_id / company_client_id 等内部字段 */
/** The public view: whitelisted fields only — never applicant_id / client_id / wallet_id / company_client_id or other internals */
function buildPublicView(e) {
  const info = e.counterparty_info || {};
  return {
    walletAddress: e.wallet_address,
    walletName: e.label || null,
    currencyCode: e.currency_code || null,
    cryptoChain: e.crypto_chain || null,
    counterpartyType: e.counterparty_type === 'company' ? 'company' : 'individual',
    firstName: info.firstName || '', lastName: info.lastName || '',
    firstNameEn: info.firstNameEn || '', lastNameEn: info.lastNameEn || '',
    fullName: info.fullName || '', fullNameEn: info.fullNameEn || '',
    ceoFirstName: e.ceo_info?.firstName || '', ceoLastName: e.ceo_info?.lastName || '',
    ceoFirstNameEn: e.ceo_info?.firstNameEn || '', ceoLastNameEn: e.ceo_info?.lastNameEn || '',
    vaspInternalId: e.vasp_internal_id || '',
    externalUserId: e.external_user_id || '',
    clientNotifyEmail: e.client_notify_email || '',
  };
}

/**
 * 确认页「关联本公司客户」下拉的可选范围：该条目所属 Fireblocks workspace 绑定的未禁用本公司客户，加上
 * 条目当前已关联的那个（若不在前者里）。只返回 id + 公司名——这是免登录链接，绝不能把全部客户列表
 * 暴露给持有链接的人，也不返回邮箱、external_user_id 等内部字段。条目没有 workspace 时只可能有当前关联项。
 * The selectable range for the confirm page's "linked company client" dropdown: the non-disabled company
 * clients bound to the entry's Fireblocks workspace, plus the one the entry is currently linked to (if not
 * already among them). Returns id + company name only — this is a login-free link and must never expose
 * the full client list to whoever holds it, nor emails, external_user_id or other internals. An entry with
 * no workspace can only offer its current link.
 */
async function selectableClients(row) {
  const byId = new Map();
  const add = c => { if (c) byId.set(c.id, { id: c.id, name: c.company_info?.companyName || `Client #${c.id}` }); };
  if (row.fireblocks_workspace_id) {
    for (const c of await companyClientPersist.listClientsByWorkspace(row.fireblocks_workspace_id)) add(c);
  }
  if (row.company_client_id && !byId.has(row.company_client_id)) add(await companyClientPersist.getClient(row.company_client_id));
  return [...byId.values()];
}

/** 预选项（纯函数）：条目已有关联就用它；否则可选项恰好只有一个时预选它；其余留空让操作者自己选
 *  Preselection (pure): the entry's existing link if any; otherwise the only option when there is exactly one;
 *  otherwise empty, leaving the operator to choose */
function pickDefaultClientId(row, options) {
  if (row.company_client_id && options.some(o => o.id === row.company_client_id)) return row.company_client_id;
  return options.length === 1 ? options[0].id : '';
}

async function loadRowByToken(token) {
  const r = await dbClient.query(
    `SELECT r.id AS request_id, r.expires_at, r.submitted_at, d.*
       FROM counterparty_confirm_requests r
       JOIN travel_rule_counterparty_directory d ON d.id = r.entry_id
      WHERE r.token_hash = $1`,
    [hashToken(token)]
  );
  return r.rows[0] || null;
}

/**
 * 按 token 取确认页数据。
 * @returns {Promise<{state:'invalid'|'expired'|'submitted'|'ok', view?:object}>}
 */
async function getByToken(token) {
  if (!dbClient.isConfigured() || typeof token !== 'string' || token.length < 20 || token.length > 128) return { state: 'invalid' };
  const row = await loadRowByToken(token);
  if (!row) return { state: 'invalid' };
  if (row.submitted_at) return { state: 'submitted' };
  if (new Date(row.expires_at) <= new Date()) return { state: 'expired' };
  const old = await loadConflictOld(row);
  // 冲突时：下拉的可选范围和默认值也参考旧条目已关联的客户；表单预填「最新信息」，缺的邮箱 / VASP / externalUserId /
  // CEO 用旧条目的补上，客户确认时就不用重填
  // On a conflict: the dropdown's range and default also consider the client the old entry is linked to; the
  // form is pre-filled with the "latest" details, with a missing email / VASP / externalUserId / CEO filled
  // from the old entry so the client need not retype them
  const scope = old ? { ...row, company_client_id: row.company_client_id || old.company_client_id } : row;
  const options = await selectableClients(scope);
  const view = { ...buildPublicView(row), companyClients: options, companyClientId: pickDefaultClientId(scope, options) };
  if (old) {
    const ov = buildPublicView(old);
    for (const k of ['clientNotifyEmail', 'vaspInternalId', 'externalUserId', 'ceoFirstName', 'ceoLastName', 'ceoFirstNameEn', 'ceoLastNameEn']) view[k] = view[k] || ov[k];
    view.conflict = buildConflictView(old);
  }
  return { state: 'ok', view };
}

/**
 * 冲突待决时客户必须明确选择：'overwrite'（使用最新信息）或 'keep'（保留现有信息、舍弃最新）。
 * 不在冲突中则没有决定（返回 null）。纯函数。
 *
 * 注意：请求值 'overwrite' 是历史遗留的名字，现在的含义是「使用最新信息」——新条目写入提交的信息并生效、旧条目被舍弃
 * （见 submit()），**不再**把信息覆盖写回旧条目。名字故意没改：确认页的单选框 value 是 'overwrite'，部署时已经打开着
 * 页面的客户提交的还是这个值，改名会让他们的提交被拒（「请选择…」）。对应地，返回给页面的 outcome 已改名为 'replaced'
 * （页面和后端一起部署，且 outcome 只在提交成功后读一次，不存在新旧不一致的窗口）。
 * 'keep'（保留现有）不变。无论旧条目是白名单来源还是人工录入，处理方式相同。
 *
 * When a conflict is pending the client must choose explicitly: 'overwrite' (use the latest information) or
 * 'keep' (keep the existing information, discard the latest). Outside a conflict there is no decision (returns
 * null). Pure.
 *
 * Note: the request value 'overwrite' is a legacy name that now means "use the latest information" — the new
 * entry gets the submitted details and takes effect while the old entry is retired (see submit()); nothing is
 * written back over the old entry anymore. The name was deliberately NOT changed: the confirm page's radio value
 * is 'overwrite', and a client who already has the page open at deploy time still submits that value — renaming
 * it would get their submission rejected ("Please choose…"). The outcome returned to the page, by contrast, was
 * renamed to 'replaced' (page and backend deploy together, and the outcome is read once, after a successful
 * submit, so there is no old/new mismatch window). 'keep' is unchanged. The old entry is handled the same way
 * whether it came from the whitelist or was entered manually.
 */
function resolveDecision(body, inConflict) {
  if (!inConflict) return null;
  const d = body?.decision;
  if (d === 'overwrite' || d === 'keep') return d;
  throw new ConfirmValidationError('Please choose whether to use the latest information or keep the existing information.');
}

/**
 * 「使用最新」时新条目最终关联哪个本公司客户（纯函数）：表单里明确选了（含「不关联」= null）就用它；没动表单就沿用新条目自己的，
 * 再没有就沿用旧条目已关联的——旧条目被舍弃后，它辛苦关联好的客户不能丢。返回 undefined 表示不需要写（保持不变）。
 * Which company client the new entry ends up linked to on "use the latest" (pure): an explicit pick in the form
 * (including "none" = null) wins; otherwise the new entry's own link, then the one the old entry had — once the
 * old entry is retired, the client link it carried must not be lost. undefined means nothing needs writing.
 */
function pickReplacementClientId(data, row, old) {
  if (data && data.companyClientId !== undefined) return data.companyClientId;
  if (row && row.company_client_id) return undefined;
  return old && old.company_client_id ? old.company_client_id : undefined;
}

/**
 * 提交确认：校验 → 原子占位（并发重复提交只有一个成功）→ 写条目（事务内，失败整体回滚、占位一并撤销）。
 * 普通确认：写入这条条目并置为已确认。
 * 冲突确认（同一 workspace 里该地址 + 资产已被绑定过，见 findDuplicateEntry）：客户二选一——
 *   overwrite（用最新信息）：新条目写入提交的信息并转为已确认（active），旧条目转为 superseded（舍弃，不再参与匹配 / 查询）；
 *     新条目沿用旧条目已关联的本公司客户（表单里没有重新选择时）。不再把信息写回旧条目。
 *   keep（保留现有）：旧条目不动，新条目转为 superseded（舍弃最新信息，不需要填写任何资料）。
 * 被舍弃的条目留作 superseded 墓碑而不是物理删除：否则 Fireblocks 重复投递同一事件时会把它重新建出来。
 * 两种选择之后都会给本公司客户的白名单管理邮箱发结果告知，提醒其到 Fireblocks 手动删除被舍弃的那个白名单地址。
 *
 * Submits the confirmation: validate -> atomic claim (only one of concurrent duplicate submits wins) ->
 * write the entry (inside a transaction; on failure everything rolls back, claim included).
 * Normal confirmation: writes this entry and makes it confirmed.
 * Conflict confirmation (the same workspace has already bound this address + asset, see findDuplicateEntry): the client picks one of two —
 *   overwrite ("use the latest"): the new entry gets the submitted details and becomes confirmed (active), and the
 *     old entry becomes superseded (retired, out of matching / lookups); the new entry inherits the company client
 *     the old one was linked to (unless the form picked another). Nothing is written back into the old entry anymore.
 *   keep: leaves the old entry alone and turns the new entry superseded (the latest details are discarded,
 *     nothing needs to be filled in).
 * The retired entry stays as a superseded tombstone instead of being physically deleted: otherwise a redelivered
 * Fireblocks event would just recreate it. Either way, the linked company client's whitelist management email gets
 * a result notification asking them to delete the retired whitelist address from Fireblocks by hand.
 * @returns {Promise<{state:'invalid'|'expired'|'submitted'|'done', outcome?:'confirmed'|'replaced'|'kept'}>}
 */
async function submit(token, body, ip) {
  if (!dbClient.isConfigured() || typeof token !== 'string' || token.length < 20 || token.length > 128) return { state: 'invalid' };
  const row = await loadRowByToken(token);
  if (!row) return { state: 'invalid' };
  if (row.submitted_at) return { state: 'submitted' };
  if (new Date(row.expires_at) <= new Date()) return { state: 'expired' };

  const old = await loadConflictOld(row);
  const decision = resolveDecision(body, !!old); // 先校验：校验失败不消耗链接 / validate first: a validation failure doesn't burn the link
  const data = decision === 'keep' ? null : validateSubmission(body);

  // 选了具体客户时，必须在该条目可选范围内（防止持有链接的人把条目关联到任意别的客户）；先校验再占位，
  // 校验失败不消耗链接
  // A chosen client must be within this entry's selectable range (so whoever holds the link can't link the
  // entry to an arbitrary other client); validated before claiming, so a failure doesn't burn the link
  if (data?.companyClientId) {
    const scope = old ? { ...row, company_client_id: row.company_client_id || old.company_client_id } : row;
    const options = await selectableClients(scope);
    if (!options.some(o => o.id === data.companyClientId)) throw new ConfirmValidationError('Please choose a valid company client.');
  }

  const pool = dbClient.getService().getPool();
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    const claim = await conn.query(
      `UPDATE counterparty_confirm_requests
          SET submitted_at = NOW(), submitted_ip = $2
        WHERE token_hash = $1 AND submitted_at IS NULL AND expires_at > NOW()
        RETURNING entry_id`,
      [hashToken(token), ip ? String(ip).slice(0, 64) : null]
    );
    if (!claim.rows[0]) {
      await conn.query('ROLLBACK');
      // 没占位成功：区分过期 / 已提交 / 不存在，仅用于页面提示
      // Claim failed: tell expired / already-submitted / unknown apart, purely for the page message
      const probe = await getByToken(token);
      return { state: probe.state === 'ok' ? 'invalid' : probe.state };
    }
    const entryId = claim.rows[0].entry_id;

    // 写入客户提交的信息并置为已确认；conflict_entry_id 一并清掉（冲突已决）。clientId 由调用方算好：
    // undefined = 不动已有关联；null / 数字 = 明确设置
    // Writes the submitted details and marks the entry confirmed; conflict_entry_id is cleared too (the conflict
    // is decided). clientId is computed by the caller: undefined = leave the existing link alone; null / a number = set it
    const writeDetails = (id, clientId) => conn.query(
      `UPDATE travel_rule_counterparty_directory
          SET counterparty_type = $2, counterparty_info = $3, client_notify_email = $4,
              ceo_info = $5, vasp_internal_id = $6, external_user_id = $7,
              company_client_id = CASE WHEN $8::boolean THEN $9::integer ELSE company_client_id END,
              conflict_entry_id = NULL, status = 'active', manually_edited = TRUE, updated_at = NOW()
        WHERE id = $1`,
      [id, data.counterpartyType, JSON.stringify(data.counterpartyInfo), data.clientNotifyEmail,
       data.ceoInfo ? JSON.stringify(data.ceoInfo) : null, data.vaspInternalId, data.externalUserId,
       clientId !== undefined, clientId ?? null]
    );
    const supersede = (id, note, replacedBy = null) => conn.query(
      `UPDATE travel_rule_counterparty_directory
          SET status = 'superseded', notes = $2, conflict_entry_id = COALESCE($3::integer, conflict_entry_id), updated_at = NOW()
        WHERE id = $1`,
      [id, note, replacedBy]
    );

    let outcome = 'confirmed';
    // decision 'overwrite' 的含义是「使用最新信息」（名字是历史遗留，见 resolveDecision）：新条目生效、旧条目舍弃；
    // 旧条目是白名单来源还是人工录入都一样处理，人工录入的旧记录同样会被舍弃（用户确认，2026-10-26）
    // decision 'overwrite' means "use the latest information" (legacy name, see resolveDecision): the new entry takes
    // effect and the old one is retired; an old entry from the whitelist and a manually entered one are treated alike —
    // a manual old record is retired too (confirmed by the user, 2026-10-26)
    if (decision === 'overwrite') {
      await writeDetails(entryId, pickReplacementClientId(data, row, old));
      await supersede(old.id, `已被条目 #${entryId} 替代：客户选择使用最新信息，本条记录已舍弃 / Superseded by entry #${entryId}: the client chose to use the latest information, so this record was retired`, entryId);
      outcome = 'replaced';
    } else if (decision === 'keep') {
      await supersede(entryId, `已舍弃：客户选择保留条目 #${old.id} 的现有信息 / Discarded: the client chose to keep the existing information on entry #${old.id}`);
      outcome = 'kept';
    } else {
      await writeDetails(entryId, data.companyClientId);
    }
    await conn.query('COMMIT');
    // 确认生效后（普通确认 / 使用最新），检查有没有入金交易在等这个地址：有的话继续它们的 Travel Rule 下一步。
    // 不等待结果（不拖慢响应）；懒加载避免和 inbound-whitelist-service 循环引用。keep（保留现有）没有新生效的条目。
    // After the confirmation takes effect (normal confirm / use the latest), check for inbound transactions waiting on
    // this address and continue their Travel Rule next step. Not awaited (no slowing the response); lazily
    // required to avoid a cycle with inbound-whitelist-service. "keep" produces no newly effective entry.
    if (decision !== 'keep') {
      directoryService.getEntry(entryId)
        .then(e => e && require('./inbound-whitelist-service').triggerAfterActivated(e, 'confirm_page'))
        .catch(err => console.warn('[Counterparty Confirm] 触发入金恢复失败:', err.message));
    }
    // 冲突处理（使用最新 / 保留，不论选哪个）：告知对应本公司客户现在绑定的信息，并请其到 Fireblocks 手动删除被舍弃的白名单地址。
    // 收件客户：表单里选的 > 旧条目关联的 > 新条目关联的。不等待结果、不影响响应。
    // Conflict handled (use the latest / keep, whichever): tell the linked company client what is now bound and ask them
    // to delete the retired whitelist address from Fireblocks by hand. Recipient client: the one picked in the form >
    // the one linked on the old entry > the one linked on the new entry. Not awaited, never affects the response.
    if (old) {
      const recipientClientId = (decision === 'overwrite' ? data?.companyClientId : null) || old.company_client_id || row.company_client_id || null;
      Promise.all([directoryService.getEntry(old.id), directoryService.getEntry(entryId)])
        .then(([oldRow, newRow]) => {
          const [bound, retired] = decision === 'overwrite' ? [newRow, oldRow] : [oldRow, newRow];
          return notifyConflictResolved({ outcome, superseded: retired || (decision === 'overwrite' ? old : row), bound, clientId: recipientClientId });
        })
        .catch(err => console.warn('[Counterparty Confirm] 冲突处理结果告知失败:', err.message));
    }
    console.log(`[Counterparty Confirm] 客户已提交确认 (entryId=${entryId}, outcome=${outcome}${old ? `, oldEntryId=${old.id}` : ''}, ip=${ip || '-'})`);
    return { state: 'done', outcome };
  } catch (e) {
    await conn.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

module.exports = {
  pickReplacementClientId,
  requestConfirmation, notifyAutoFilled, getByToken, submit,
  // 纯函数，导出供单测 / pure helpers, exported for unit tests
  generateToken, hashToken, validateSubmission, decideConfirmDeliveries, notifyConflictResolved, describeWalletId, buildPublicView, pickDefaultClientId,
  resolveDecision, buildConflictView, displayIdentity,
  ConfirmValidationError,
};
