// 已录入对手方管理页（/counterparties.html）。独立于 travel-rule.js——后者绑定了整个主页面的 DOM，
// 不能单独引入；这里只复制"对手方地址簿"这一块所需的最小逻辑，调用的仍是同一套 /api/counterparties。
// Entered-counterparties management page (/counterparties.html). Independent of travel-rule.js — that
// file is bound to the main page's whole DOM and can't be loaded on its own; only the minimal
// counterparty-directory logic is duplicated here, still calling the same /api/counterparties endpoints.

const PAGE_SIZE = 20;
let _page = 1;
let _items = [];           // 当前页条目，供编辑回填 / current page's entries, used to fill the edit form
let _editId = null;
let _workspaces = [];
let _companyClients = [];
let _credentialId = '';

// 与 travel-rule.js 的 api() 同一约定：401 = session 过期，整页跳登录
// Same convention as travel-rule.js's api(): 401 = session expired, redirect to the login page
async function api(path, method = 'GET', body = null) {
  const opt = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) opt.body = JSON.stringify(body);
  const r = await fetch(path, opt);
  if (r.status === 401) {
    location.href = '/login.html';
    return new Promise(() => {});
  }
  return r.json();
}

function show(data, type = 'ok') {
  const el = g('res');
  el.className = `res show ${type}`;
  el.textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
}

// 用户录入的文本（别名/姓名/备注）进 innerHTML 前转义
// User-entered text (alias/name/notes) is escaped before going into innerHTML
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ── 凭证 / Credentials ─────────────────────────────────
// 本页没有凭证选择器：沿用主 Travel Rule 页面顶部保存的选择（localStorage 'tr_credentialId'，两页共用）。
// 与主页面 restoreCredentialSelection() 同一规则——已停用/已删除的凭证视为"未指定"。
// This page has no credential picker: it reuses the selection saved by the main Travel Rule page's top
// bar (localStorage 'tr_credentialId', shared by both pages), with the same rule as the main page's
// restoreCredentialSelection() — a deactivated/deleted credential counts as "unspecified".
async function loadCredentials() {
  // 'counterparty_only' 账号没有权限访问凭证接口，也没有"主页面顶部选择"可沿用 → 一律按"未指定"
  // （新条目用系统默认凭证决定 env 与租户）
  // A 'counterparty_only' account has no access to the credential endpoint and no "main page top-bar
  // selection" to reuse -> always "unspecified" (new entries use the system default credential to
  // decide env and tenant)
  if (_me?.role === 'counterparty_only') { _credentialId = ''; return; }
  let creds = [];
  try {
    const resp = await api('/api/tr/credentials?activeOnly=1');
    creds = resp.success ? (resp.data || []) : [];
  } catch {}
  let saved = '';
  try { saved = localStorage.getItem('tr_credentialId') || ''; } catch {}
  _credentialId = creds.some(c => String(c.id) === String(saved)) ? saved : '';
}

// ── 下拉数据 / Dropdown data ───────────────────────────
function fbWorkspaceLabel(workspaceId) {
  if (!workspaceId) return '-';
  const ws = _workspaces.find(w => w.id === workspaceId);
  return ws ? (ws.label || ws.id) : workspaceId;
}

// Workspace + 本公司客户的下拉数据来自精简接口 /api/counterparties/lookups（只含 id/名称），而不是完整的
// /api/fireblocks/workspaces、/api/company-clients——'counterparty_only' 账号只被允许访问
// /api/counterparties/*。
// The Workspace + company-client dropdown data comes from the slim /api/counterparties/lookups (ids and
// names only) instead of the full /api/fireblocks/workspaces and /api/company-clients — a
// 'counterparty_only' account may only reach /api/counterparties/*.
async function loadLookups() {
  try {
    const d = await api('/api/counterparties/lookups');
    if (!d.success) return;
    _workspaces = d.data.workspaces || [];
    _companyClients = d.data.companyClients || [];

    const ws = g('f-ws');
    const prevWs = ws.value;
    ws.innerHTML = '<option value="">— 不指定 —</option>'
      + _workspaces.map(w => `<option value="${esc(w.id)}">${esc(w.label || w.id)}（${esc(w.id)}）</option>`).join('');
    if (_workspaces.some(w => w.id === prevWs)) ws.value = prevWs;

    const cl = g('f-client');
    const prevCl = cl.value;
    cl.innerHTML = '<option value="">— 不关联 —</option>'
      + _companyClients.map(c => `<option value="${c.id}">#${c.id} ${esc(c.name)}</option>`).join('');
    if (_companyClients.some(c => String(c.id) === prevCl)) cl.value = prevCl;
  } catch {}
}

// 当前登录账号：用于隐藏无权访问的入口、显示"登录为 X"和登出按钮
// The current account: used to hide entry points it can't use and to show "signed in as X" + logout
let _me = null;

async function loadMe() {
  try {
    const d = await fetch('/auth/me').then(r => r.json());
    _me = d.success ? d.data : null;
  } catch { _me = null; }
  const restricted = _me?.role === 'counterparty_only';
  document.querySelectorAll('[data-admin-only]').forEach(el => { el.style.display = restricted ? 'none' : ''; });
  if (_me) {
    g('who').textContent = `👤 ${_me.displayName || _me.username}`;
    g('logout-btn').style.display = '';
  }
}

async function logout() {
  try { await fetch('/auth/logout', { method: 'POST' }); } catch {}
  location.href = '/login.html';
}

// ── 列表 / List ────────────────────────────────────────
function displayName(e) {
  if (e.label) return e.label;
  const info = e.counterparty_info || {};
  return e.counterparty_type === 'company'
    ? (info.fullName || e.wallet_address)
    : [info.firstName, info.lastName].filter(Boolean).join(' ') || e.wallet_address;
}

function sourceBadge(e) {
  if (e.source === 'sumsub_verified') return `<span style="color:#059669" title="applicantId=${esc(e.applicant_id || '-')}">Sumsub 验证</span>`;
  if (e.source === 'whitelist')       return '<span style="color:#0891b2">白名单</span>';
  if (e.source === 'inbound_auto')    return '<span style="color:#d97706">自动入金发现</span>';
  return '<span style="color:#6b7280">人工录入</span>';
}

const statusBadge = e => e.status === 'pending'
  ? '<span style="color:#d97706;font-weight:700">⏳ 待确认</span>'
  : e.status === 'superseded'
    ? '<span style="color:#6b7280">🗂 已替代 / 舍弃</span>'
    : '<span style="color:#059669">✅ 已确认</span>';

const typeLabel = e => e.counterparty_type === 'company'
  ? '<span style="color:#4f6ef7">公司</span>'
  : '<span style="color:#6b7280">个人</span>';

const fmtTime = t => t ? new Date(t).toLocaleString() : '-';

async function loadList(page) {
  if (page) _page = page;
  const params = new URLSearchParams();
  if (v('f-search')) params.set('q', v('f-search'));
  // 本页显式传 status：默认 "all"，待确认条目才看得到（接口不传 status 时只返回已确认）
  // This page always passes status explicitly: "all" by default, so pending rows are visible (the
  // endpoint returns only confirmed rows when status is omitted)
  params.set('status', v('f-status') || 'all');
  params.set('page', _page);
  params.set('pageSize', PAGE_SIZE);
  try {
    const d = await api(`/api/counterparties?${params}`);
    if (!d.success) { g('list').innerHTML = `<div class="empty warn">加载失败：${esc(JSON.stringify(d.error))}</div>`; return; }
    _items = d.data || [];
    renderList(_items, d.total || 0, d.page || _page);
    loadIssueBanner();
  } catch (e) {
    g('list').innerHTML = `<div class="empty warn">加载失败：${esc(e.message)}</div>`;
  }
}

function onSearch() { _page = 1; loadList(); }

// 顶部提示：有多少条冲突 / 重复条目在等处理，点按钮只看这些
// Top notice: how many conflict / duplicate entries are waiting, with a button to show only those
async function loadIssueBanner() {
  const el = g('issue-banner');
  try {
    const d = await api('/api/counterparties?status=issue&page=1&pageSize=1');
    const n = d.success ? (d.total || 0) : 0;
    if (!n) { el.style.display = 'none'; return; }
    el.style.display = '';
    el.innerHTML = `<span>⚠ 有 <b>${n}</b> 条冲突 / 重复的待确认条目在等待处理</span>`
      + (v('f-status') === 'issue' ? '' : '<button class="btn p sm" onclick="g(\'f-status\').value=\'issue\';onSearch()">只看这些</button>');
  } catch { el.style.display = 'none'; }
}

// 多行单元格：每格上下排列相关信息（主行加粗，副行灰色小字），把原来 16 列合并成 7 列，窗口再窄也基本不用横向滚动
// Multi-line cells: related info stacked inside one cell (a bold main line, grey small sub-lines),
// merging the former 16 columns into 7 so there's little to no horizontal scrolling even in a narrow window
const line = (html, cls = 'sub') => html ? `<div class="${cls}">${html}</div>` : '';

// 身份名称：公司 → 公司全称（+英文名）；个人 → 名 姓（+英文名）。待确认条目身份为空时返回 ''
// Identity name: company -> full name (+ English name); individual -> first last (+ English name).
// Returns '' for a pending entry whose identity is still empty
function identityName(e) {
  const info = e.counterparty_info || {};
  if (e.counterparty_type === 'company') return { main: info.fullName || '', en: info.fullNameEn || '' };
  return {
    main: [info.firstName, info.lastName].filter(Boolean).join(' '),
    en: [info.firstNameEn, info.lastNameEn].filter(Boolean).join(' '),
  };
}

function companyClientLabel(id) {
  if (!id) return '';
  const c = _companyClients.find(x => String(x.id) === String(id));
  return c ? `#${c.id} ${c.name}` : `#${id}`;
}

function nameCell(e) {
  const idn = identityName(e);
  // 公司全称/个人全名是主信息（大字，放第一行）；label 对白名单条目是 Fireblocks 白名单钱包名、
  // 对人工条目是别名，只作辅助（小字，放第二行）
  // The company full name / individual's full name is the primary info (large, first line); label is
  // the Fireblocks whitelist wallet name for whitelist entries and the alias for manual ones, only
  // secondary (small, second line)
  const labelTag = e.source === 'whitelist' ? '白名单名称' : '别名';
  return [
    line(idn.main
      ? `${esc(idn.main)}${idn.en ? ` <span class="en">/ ${esc(idn.en)}</span>` : ''}`
      : '<span class="warn">身份信息未填</span>', 'name'),
    line(`${typeLabel(e)}${e.ceo_info ? ` <span class="muted">· CEO：${esc([e.ceo_info.firstName, e.ceo_info.lastName].filter(Boolean).join(' '))}</span>` : ''}`),
    line(e.label ? `<span class="tag">${labelTag}</span><span class="label-small">${esc(e.label)}</span>` : ''),
  ].join('');
}

function walletCell(e) {
  return [
    line(`<code>${esc(e.wallet_address)}</code>`, 'main'),
    line([e.currency_code, e.crypto_chain].filter(Boolean).map(esc).join(' · ')),
    line(e.wallet_id ? `Fireblocks wallet：${esc(e.wallet_id)}` : ''),
  ].join('');
}

function renderList(list, total, page) {
  const el = g('list');
  if (!list.length) {
    el.innerHTML = `<div class="empty">${total ? '该页无数据' : '没有符合条件的对手方'}</div>`;
    return;
  }
  const totalPages = Math.max(Math.ceil((total || list.length) / PAGE_SIZE), 1);
  el.innerHTML = `
    <div class="tbl-wrap"><table>
      <thead><tr>
        <th>名称 / 身份</th><th>状态 / 来源</th><th>钱包</th><th>标识</th>
        <th>联系 / 关联</th><th>备注 / 更新</th><th></th>
      </tr></thead>
      <tbody>
        ${list.map(e => `
          <tr class="${e.status === 'pending' ? 'pending' : e.status === 'superseded' ? 'superseded' : ''}">
            <td>${nameCell(e)}</td>
            <td>${line(statusBadge(e), 'main')}${line(sourceBadge(e))}${line(e.status === 'pending' && e.source === 'inbound_auto' && !e.conflict_entry_id ? `<span class="warn">⏳ 等待客户在 Fireblocks 创建白名单${e.inbound_notice_sent_at ? `（已等待 ${Math.max(Math.floor((Date.now() - new Date(e.inbound_notice_sent_at).getTime()) / 86400000), 0)} 天${e.inbound_reminder_sent_at ? '，已提醒' : ''}）` : '（尚未发出通知）'}</span>` : '')}${line(e.status === 'pending' && e.conflict_entry_id ? `<span class="warn">${e.has_confirm_request ? `⚠ 与条目 #${e.conflict_entry_id} 冲突，等待客户选择` : `⚠ 与条目 #${e.conflict_entry_id} 重复（同步后出现），需要管理员处理`}</span>` : '')}${line(e.fireblocks_workspace_id ? `Workspace：${esc(fbWorkspaceLabel(e.fireblocks_workspace_id))}` : '')}</td>
            <td>${walletCell(e)}</td>
            <td>${line(e.external_user_id ? `externalUserId：${esc(e.external_user_id)}` : '<span class="muted">externalUserId：-</span>', 'main')}${line(e.vasp_internal_id ? `VASP：<code>${esc(e.vasp_internal_id)}</code>` : '<span class="muted">VASP：-</span>')}</td>
            <td>${line(e.client_notify_email ? `📧 ${esc(e.client_notify_email)}` : '<span class="warn">📧 对方通知邮箱未填</span>', 'main')}${line(e.company_client_id ? `关联客户：${esc(companyClientLabel(e.company_client_id))}` : '')}</td>
            <td>${line(e.notes ? esc(e.notes) : '<span class="muted">-</span>', 'main')}${line(fmtTime(e.updated_at))}</td>
            <td class="nowrap">
              <button class="btn g sm" onclick="startEdit(${e.id})">✏️ 修改</button>
              <button class="btn g sm" onclick="remove(${e.id})">🗑️ 删除</button>
            </td>
          </tr>`).join('')}
      </tbody>
    </table></div>
    <div class="pager">
      <span>共 ${total ?? list.length} 条，第 ${page || 1}/${totalPages} 页</span>
      <span style="display:flex;gap:6px">
        <button class="btn g sm" ${(page || 1) <= 1 ? 'disabled' : ''} onclick="loadList(${(page || 1) - 1})">‹ 上一页</button>
        <button class="btn g sm" ${(page || 1) >= totalPages ? 'disabled' : ''} onclick="loadList(${(page || 1) + 1})">下一页 ›</button>
      </span>
    </div>`;
}

// ── 表单 / Form ────────────────────────────────────────
function currentType() { return document.querySelector('input[name="f-type"]:checked').value; }

function onTypeChange() {
  const company = currentType() === 'company';
  g('individual-fields').style.display = company ? 'none' : '';
  g('company-fields').style.display    = company ? '' : 'none';
  g('ceo-fields').style.display        = company ? '' : 'none';
}

const FORM_IDS = ['f-label', 'f-fname', 'f-lname', 'f-fname-en', 'f-lname-en', 'f-fullname', 'f-fullname-en',
  'f-ceo-fname', 'f-ceo-lname', 'f-ceo-fname-en', 'f-ceo-lname-en', 'f-wallet', 'f-vasp', 'f-external-user-id',
  'f-currency', 'f-chain', 'f-ws', 'f-client', 'f-notify-email', 'f-notes'];

// 回到"新建"状态：清空整个表单（编辑完成/取消编辑/点"新建"都走这里）
// Back to "create" mode: clears the whole form (finishing an edit / cancelling / clicking "New" all land here)
function startCreate() {
  _editId = null;
  FORM_IDS.forEach(id => { g(id).value = ''; });
  document.querySelector('input[name="f-type"][value="individual"]').checked = true;
  g('f-entry-status').value = 'active';
  onTypeChange();
  g('form-title').textContent = '➕ 录入对手方';
  g('save-btn').textContent = '➕ 保存';
  g('cancel-btn').style.display = 'none';
  g('res').className = 'res';
}

function startEdit(id) {
  const e = _items.find(x => String(x.id) === String(id));
  if (!e) return;
  startCreate();
  _editId = id;
  const info = e.counterparty_info || {};
  g('f-label').value = e.label || '';
  document.querySelector(`input[name="f-type"][value="${e.counterparty_type}"]`).checked = true;
  onTypeChange();
  if (e.counterparty_type === 'company') {
    g('f-fullname').value    = info.fullName || '';
    g('f-fullname-en').value = info.fullNameEn || '';
    g('f-ceo-fname').value    = e.ceo_info?.firstName || '';
    g('f-ceo-lname').value    = e.ceo_info?.lastName || '';
    g('f-ceo-fname-en').value = e.ceo_info?.firstNameEn || '';
    g('f-ceo-lname-en').value = e.ceo_info?.lastNameEn || '';
  } else {
    g('f-fname').value    = info.firstName || '';
    g('f-lname').value    = info.lastName || '';
    g('f-fname-en').value = info.firstNameEn || '';
    g('f-lname-en').value = info.lastNameEn || '';
  }
  g('f-wallet').value = e.wallet_address || '';
  g('f-vasp').value = e.vasp_internal_id || '';
  g('f-external-user-id').value = e.external_user_id || '';
  g('f-currency').value = e.currency_code || '';
  g('f-chain').value = e.crypto_chain || '';
  g('f-ws').value = e.fireblocks_workspace_id || '';
  g('f-client').value = e.company_client_id || '';
  g('f-notify-email').value = e.client_notify_email || '';
  g('f-notes').value = e.notes || '';
  g('f-entry-status').value = ['pending', 'superseded'].includes(e.status) ? e.status : 'active';

  g('form-title').textContent = `✏️ 修改对手方 #${e.id}`;
  g('save-btn').textContent = '💾 更新';
  g('cancel-btn').style.display = '';
  g('form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function save() {
  const type = currentType();
  const status = v('f-entry-status') || 'active';
  const info = type === 'company'
    ? { fullName: v('f-fullname'), fullNameEn: v('f-fullname-en') || undefined }
    : { firstName: v('f-fname'), lastName: v('f-lname'), firstNameEn: v('f-fname-en') || undefined, lastNameEn: v('f-lname-en') || undefined };

  if (!v('f-wallet')) { alert('请填写钱包地址'); return; }
  // 身份信息只在"已确认"时必填：待确认条目本来就是身份未知（自动入金建的），允许先保存再慢慢补全
  // Identity is only required for "confirmed" entries: a pending entry is by definition one whose
  // identity is unknown (auto-created by inbound), so it may be saved first and completed later
  if (status === 'active') {
    if (type === 'company' && !info.fullName) { alert('已确认的对手方需要填写公司全称'); return; }
    if (type === 'individual' && (!info.firstName || !info.lastName)) { alert('已确认的对手方需要填写名/姓'); return; }
  }

  let ceo = null;
  if (type === 'company') {
    const firstName = v('f-ceo-fname'), lastName = v('f-ceo-lname');
    if (firstName || lastName) {
      if (!firstName || !lastName) { alert('CEO 信息若填写，名/姓需同时填写'); return; }
      ceo = { firstName, lastName, firstNameEn: v('f-ceo-fname-en') || undefined, lastNameEn: v('f-ceo-lname-en') || undefined };
    }
  }

  const body = {
    label: v('f-label') || undefined,
    counterpartyType: type,
    counterpartyInfo: info,
    ceo,
    walletAddress: v('f-wallet'),
    currencyCode: v('f-currency') || undefined,
    cryptoChain: v('f-chain') || undefined,
    vaspInternalId: v('f-vasp') || undefined,
    externalUserId: v('f-external-user-id') || undefined,
    fireblocksWorkspaceId: v('f-ws') || undefined,
    companyClientId: v('f-client') || undefined,
    // 空串而不是 undefined：编辑时才能把已有邮箱清空（undefined 会被 JSON 丢掉）
    // An empty string rather than undefined: that's what lets an edit clear an existing email
    // (undefined is dropped by JSON)
    clientNotifyEmail: v('f-notify-email'),
    status,
    notes: v('f-notes') || undefined,
    // 新建时服务端据此决定 env 与租户标签；编辑时服务端不处理该字段
    // On create the server uses it to decide env and the tenant tag; on edit the server ignores it
    topBarCredentialId: _credentialId || undefined,
  };

  show(_editId ? '更新中...' : '保存中...', 'info');
  try {
    const d = _editId
      ? await api(`/api/counterparties/${_editId}`, 'PATCH', body)
      : await api('/api/counterparties', 'POST', body);
    if (!d.success) { show(d, 'er'); return; }
    startCreate();
    show('已保存', 'ok');
    await loadList();
  } catch (e) { show({ error: e.message }, 'er'); }
}

async function remove(id) {
  const e = _items.find(x => String(x.id) === String(id));
  const name = e ? displayName(e) : `#${id}`;
  if (!confirm(`确定要删除对手方「${name}」吗？`)) return;
  if (!confirm('再次确认：删除后无法恢复，之后该钱包地址将不再被自动匹配到这条身份信息。确定删除？')) return;
  try {
    const d = await api(`/api/counterparties/${id}`, 'DELETE');
    if (!d.success) { alert('删除失败：' + JSON.stringify(d.error)); return; }
    if (String(_editId) === String(id)) startCreate();
    await loadList();
  } catch (err) { alert('删除失败：' + err.message); }
}

window.addEventListener('load', async () => {
  onTypeChange();
  // 先把 Workspace/客户/凭证加载完再渲染列表，列表里的 Workspace 名称才能显示备注名
  // Load workspaces/clients/credentials first so the list can show workspace labels
  await loadMe(); // 先知道账号角色，loadCredentials 要据此决定是否去调凭证接口 / role first: loadCredentials depends on it
  await Promise.all([loadCredentials(), loadLookups()]);
  await loadList();
});
