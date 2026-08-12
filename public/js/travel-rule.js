// ── 工具 ─────────────────────────────────────────────
// Utilities

// 整个后端只有两处会返回 401：auth-middleware.js 的 requireAuth（session 过期/未登录）、
// auth-routes.js 的登录失败（"用户名或密码错误"）——后者只会在 login.html 自己的 fetch 里出现
// （login.html 不引入这个文件，不走这个 api() 函数），所以这里只要看到 401 就一定是"session
// 过期了"，可以直接全局跳转登录页，不用逐个调用方各自判断 401 再手动处理。
// 之前的问题：session 过期后，只有真的发起了 API 请求的那个面板会报错（比如"操作日志"页调
// /api/audit-log 会显示 Not authenticated），但切换到别的面板不触发任何请求（tab() 只是切
// CSS class），看起来"其他页面还能用"，容易让人误以为只有那一个页面坏了。现在改成任何一次
// API 调用只要 401 就整页跳转 /login.html，行为跟"切页面也会被强制退出登录"一致。
// The entire backend only returns 401 from two places: auth-middleware.js's requireAuth (session
// expired/not logged in), and auth-routes.js's login failure ("invalid username or password") — the
// latter only ever shows up in login.html's own fetch call (login.html doesn't include this file, so
// it never goes through this api() function). So a 401 seen here always means "the session expired,"
// and can safely trigger a global redirect to the login page rather than making every caller check
// for 401 and handle it individually.
// Previous behavior: after the session expired, only the panel that actually made an API call would
// show an error (e.g. the "Audit Log" page's call to /api/audit-log would show "Not authenticated"),
// while switching to another panel triggered no request at all (tab() just toggles a CSS class) — so
// it looked like "the other pages still work," making it seem like only that one page was broken.
// Now any 401 from any API call redirects the whole page to /login.html, consistent with "switching
// pages also gets you kicked back to the login screen."
async function api(path, method='GET', body=null) {
  const opt = { method, headers: { 'Content-Type':'application/json' } };
  if (body) opt.body = JSON.stringify(body);
  const r = await fetch(path, opt);
  if (r.status === 401) {
    location.href = '/login.html';
    return new Promise(() => {}); // 即将跳转页面，不再 resolve，避免调用方拿着空数据继续往下渲染
  }
  return r.json();
}

function show(id, data, type='ok') {
  const el = g(id);
  el.className = `res show ${type}`;
  el.innerHTML = `<pre>${JSON.stringify(data, null, 2)}</pre>`;
}

// 两次确认：第一次只问"要不要删"，第二次把具体后果（级联清理了什么、是否可撤销）摆出来
// 再问一遍——供 Workspace / 本公司客户 / 交易对手地址簿 三处不可逆的级联删除操作复用，避免
// 手滑误删。任一次点"取消"都直接中止，不发请求。
// Two-step confirmation: the first only asks "delete or not", the second lays out the concrete
// consequences (what gets cascade-cleaned, whether it's reversible) and asks again — reused by the
// three irreversible cascading delete operations (Workspace / Company Client / Counterparty
// Directory), to guard against an accidental click. Cancelling either step aborts immediately,
// no request is sent.
function confirmTwice(firstMsg, secondMsg) {
  if (!confirm(firstMsg)) return false;
  return confirm(secondMsg);
}

// 统一的"省略号截断单元格"帮手：配合 <table style="table-layout:fixed"> 使用，超出固定列宽的
// 内容一律截断显示省略号（不换行、不溢出到相邻列），完整值放进 title 属性、悬浮即可查看。
// table-layout:fixed 只固定"列宽"本身，不会自动裁剪超宽的文字内容——如果某一列的单元格不用
// 这个帮手包一层，一旦内容超过该列固定宽度就会直接溢出、看起来像是和相邻列"内容重叠"。
// 本页所有展示 Vault 地址缓存的列表（🏦 Vault 地址缓存主列表、公司出金自动化页"从缓存选择绑定"
// 选择器）统一复用这一个帮手，保证不同数据量/不同 workspace 下的列宽表现完全一致。
// A shared "ellipsis-truncated cell" helper: pairs with <table style="table-layout:fixed">, so any
// content exceeding its fixed column width is always truncated with an ellipsis (no wrapping, no
// spilling into the neighboring column), with the full value available via the title attribute on
// hover. table-layout:fixed only fixes the column *width* itself — it does not automatically clip
// overflowing text; a column whose cells aren't wrapped with this helper will visibly overflow into
// the next column once its content exceeds the fixed width, looking like "overlapping content" with
// the neighbor. Every list on this page that displays the Vault address cache (the main "🏦 Vault
// address cache" list, and the "bind from cache" picker on the Company Outbound Automation page)
// reuses this one helper, so column-width behavior stays identical regardless of data volume or
// which workspace is selected.
function ellipsisCell(text, extraStyle = '') {
  return `<td style="padding:6px 4px;max-width:0" title="${text}">
       <span style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:block;${extraStyle}">${text}</span>
     </td>`;
}

// 换行版单元格：配合 <table style="table-layout:fixed"> 使用，超出固定列宽的内容整体换行显示
// （不截断、不用省略号），行高按内容自适应撑高。word-break:break-all 是必须的——地址/externalUserId
// 这类字符串通常没有空格等自然断行点，缺了这条超宽内容还是会在行内溢出，不会真正换行。
// 用在「🏦 Vault 地址缓存」主列表（要求完整显示，不要省略号）；「从缓存选择绑定」的选择器仍用
// 上面的 ellipsisCell()——那里是勾选操作列表，行高统一更方便扫视/勾选，保留省略号+悬浮查看。
// Wrapping-cell variant: pairs with <table style="table-layout:fixed">, wraps content exceeding the
// fixed column width onto multiple lines (no truncation, no ellipsis), with row height growing to
// fit. word-break:break-all is required — strings like addresses/externalUserIds usually have no
// natural break points (spaces etc.), so without it, overflowing content would still overflow
// inline instead of actually wrapping. Used by the main "🏦 Vault address cache" list (full content
// must be visible, no ellipsis); the "bind from cache" picker still uses ellipsisCell() above — it's
// a checkbox-selection list where uniform row height makes scanning/checking easier, so ellipsis +
// hover-to-view is kept there.
function wrapCell(text, extraStyle = '') {
  return `<td style="padding:6px 4px;font-size:11px;word-break:break-all;${extraStyle}">${text}</td>`;
}

function addEv(tlId, text, color='b') {
  const c = g(tlId);
  if (c.children.length === 1 && c.children[0].querySelector('.dot.x')) c.innerHTML = '';
  const t = new Date().toLocaleTimeString();
  c.innerHTML += `<div class="tli"><span class="dot ${color}"></span><div><div>${text}</div><div class="tltime">${t}</div></div></div>`;
  c.scrollTop = c.scrollHeight;
}

// ── Tabs ─────────────────────────────────────────────
// 二级导航（配置/手动补单/交易查询）默认收起，点击父级 .nav-toggle 才展开子菜单
// （toggleNavGroup）；选中子菜单项后除了切换面板，还要同步高亮父级 toggle 并收起下拉。
// Sub-nav groups (Config / Manual submission / Transaction query) start collapsed and only
// expand when their parent .nav-toggle is clicked (toggleNavGroup); picking a child item also
// highlights its parent toggle and collapses the dropdown again.
function tab(name, btn) {
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('on'));
  document.querySelectorAll('nav button').forEach(b => b.classList.remove('on'));
  g('p-' + name).classList.add('on');
  btn.classList.add('on');
  const group = btn.closest('.nav-group');
  if (group) {
    group.querySelector('.nav-toggle').classList.add('on');
    document.querySelectorAll('nav .nav-group.open').forEach(gr => gr.classList.remove('open'));
  }
  updateNavBreadcrumb(btn, group);
  localStorage.setItem('tr_activeTab', name);
}

// 页面栏下方的面包屑：有父级下拉菜单的页面显示「父级 › 当前页」，独立顶级按钮（如 Webhook）只显示自己
// The breadcrumb below the nav bar: pages under a dropdown group show "parent › current page";
// standalone top-level buttons (e.g. Webhook) show just themselves
function updateNavBreadcrumb(btn, group) {
  const el = g('nav-breadcrumb');
  if (!el) return;
  const leafText = btn.textContent.trim();
  if (group) {
    const groupText = group.querySelector('.nav-toggle').textContent.replace('▾', '').trim();
    el.innerHTML = `${groupText}<span class="bc-sep">›</span><span class="bc-leaf">${leafText}</span>`;
  } else {
    el.innerHTML = `<span class="bc-leaf">${leafText}</span>`;
  }
}

function toggleNavGroup(toggleBtn) {
  const group = toggleBtn.closest('.nav-group');
  const wasOpen = group.classList.contains('open');
  document.querySelectorAll('nav .nav-group.open').forEach(gr => gr.classList.remove('open'));
  if (!wasOpen) group.classList.add('open');
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.nav-group')) {
    document.querySelectorAll('nav .nav-group.open').forEach(gr => gr.classList.remove('open'));
  }
});

// 页面刷新后恢复上次所在的 Tab（localStorage）。邮件深链（?direction=in&token=...）代表用户
// 是从外部链接点进来的，此时深链的目标 Tab 优先于"上次停留位置"——readUrlParams() 已经处理过
// 这种情况，这里只在 URL 完全没带 direction/token 参数（普通刷新/直接打开）时才生效。
// Restores the last-active tab after a refresh (localStorage). An email deep link
// (?direction=in&token=...) means the user arrived via an external link, so its target tab must
// win over "last position" — readUrlParams() already handles that case; this only kicks in when
// the URL carries neither a direction nor a token param (a plain refresh / direct open).
function restoreActiveTab() {
  const sp = new URLSearchParams(location.search);
  if (sp.get('direction') || sp.get('token')) return;
  const saved = localStorage.getItem('tr_activeTab');
  if (!saved) return;
  const btn = document.querySelector(`nav button[data-tab="${saved}"]`);
  if (btn) tab(saved, btn);
}

// ── Health ───────────────────────────────────────────
async function health() {
  try {
    const d = await api('/health');
    g('hdot').className = `hdot ${d.status==='ok'?'ok':'er'}`;
    g('htext').textContent = d.status==='ok'
      ? `服务正常 | Token:${d.config?.tokenConfigured?'✅':'❌'} Secret:${d.config?.secretConfigured?'✅':'❌'}`
      : '服务异常';
  } catch { g('hdot').className='hdot er'; g('htext').textContent='无法连接'; }
}

// ── Token state ───────────────────────────────────────
const tokens = { out: null, in: null };

// ── 环境 / Level 元信息 ────────────────────────────────
// Environment / Level metadata
let META = { environments: [], defaultEnv: 'sandbox', levelNames: ['travel-rule-sdk'] };
let currentEnv = 'sandbox';

// ── Sumsub 多租户凭证（sumsub_credentials 表）────────────
// Sumsub multi-tenant credentials (sumsub_credentials table)
// currentCredentialId 为空字符串代表"不指定"，走改造前的 env-only 逻辑（系统默认凭证/静态 .env 兜底）；
// 非空时是顶部选择器选中的凭证 id，作为手动出入金优先级链的 c 档（见 sumsub-credential-resolver.js）
// currentCredentialId being empty means "unspecified" — falls through to the pre-existing env-only
// logic (system default credential / static .env fallback); when non-empty it's the credential id
// picked in the top-bar selector, feeding tier c of the manual-outbound priority chain (see
// sumsub-credential-resolver.js)
let CREDENTIALS = [];
let currentCredentialId = '';

async function loadCredentials() {
  try {
    const resp = await api('/api/tr/credentials?activeOnly=1');
    CREDENTIALS = resp.success ? (resp.data || []) : [];
  } catch { CREDENTIALS = []; }
  // 之前选中的凭证若已被停用/删除（不再出现在 activeOnly 列表里），下拉框会因为找不到匹配
  // option 自动回落到第一项("未指定")而不通知调用方——这里显式检测并同步重置 currentCredentialId/
  // currentEnv，避免出现"下拉框显示未指定，但顶部环境徽章仍停留在已失效凭证的 env"这种状态不一致
  // If the previously selected credential has since been deactivated/removed (no longer in the
  // activeOnly list), the <select> silently falls back to its first option ("unspecified") with no
  // notification to the caller — explicitly detect that here and reset currentCredentialId/
  // currentEnv in sync, avoiding a state where the dropdown shows "unspecified" but the top env
  // badge still reflects the now-invalid credential's env
  if (currentCredentialId && !CREDENTIALS.some(c => String(c.id) === String(currentCredentialId))) {
    currentCredentialId = '';
    currentEnv = META.defaultEnv || 'sandbox';
    localStorage.removeItem('tr_credentialId');
  }
  renderCredentialBar();
  renderEnvBar();
}

// 页面刷新后恢复上次选中的顶部凭证（存在 localStorage，跟随浏览器/设备，不跟随服务端）。
// 只在 window.onload 里、loadMeta()（内部已调用 loadCredentials() 填好 CREDENTIALS）完成后
// 调用一次；之后的选择变更全部走 selectTopBarCredential() 自己维护 localStorage，不会重复触发。
// Restores the last-selected top-bar credential after a page refresh (kept in localStorage,
// per-browser/device, not server-side). Called once in window.onload after loadMeta() (which
// internally calls loadCredentials() and populates CREDENTIALS); subsequent selection changes are
// all persisted by selectTopBarCredential() itself, so this never re-fires mid-session.
function restoreCredentialSelection() {
  const saved = localStorage.getItem('tr_credentialId');
  if (!saved) return;
  if (!CREDENTIALS.some(c => String(c.id) === String(saved))) {
    localStorage.removeItem('tr_credentialId');
    return;
  }
  const sel = g('topbar-credential');
  if (!sel) return;
  sel.value = saved;
  selectTopBarCredential();
}

// 邮件发送模式（Mailtrap 测试 / 真实投递，真实投递下再选 SMTP / Graph）：读取当前设置并同步两个
// 下拉框 + 未配置提示；setMailMode()/setMailTransport() 在切换时调用，失败则把下拉框还原回切换前
// 的值，避免 UI 显示与服务端实际生效的设置不一致。
// Email send mode (Mailtrap test / real delivery, with an SMTP / Graph choice within real delivery):
// reads the current settings and syncs both dropdowns + the "not configured" hint; setMailMode()/
// setMailTransport() are called on toggle — on failure they revert the dropdown to its pre-toggle
// value, avoiding the UI showing a setting that isn't actually in effect server-side.
let MAIL_SETTINGS = { mode: 'mailtrap', realTransport: 'smtp', mailtrapConfigured: false, smtpConfigured: false, graphConfigured: false, realConfigured: false };

async function loadMailSettings() {
  try {
    const resp = await api('/api/mail-settings');
    if (resp.success) MAIL_SETTINGS = resp.data;
  } catch {}
  const sel = g('mail-mode-select');
  if (sel) sel.value = MAIL_SETTINGS.mode;
  const transportSel = g('mail-transport-select');
  if (transportSel) {
    transportSel.value = MAIL_SETTINGS.realTransport;
    transportSel.style.display = MAIL_SETTINGS.mode === 'real' ? '' : 'none';
  }
  renderMailModeWarning();
}

function renderMailModeWarning() {
  const warn = g('mail-mode-warning');
  if (!warn) return;
  const configured = MAIL_SETTINGS.mode === 'real' ? MAIL_SETTINGS.realConfigured : MAIL_SETTINGS.mailtrapConfigured;
  const label = MAIL_SETTINGS.mode === 'real' ? (MAIL_SETTINGS.realTransport === 'graph' ? 'Graph' : 'SMTP') : 'Mailtrap';
  warn.textContent = `⚠️ 真实模式未配置 ${label}，发信会被跳过`;
  warn.style.display = configured ? 'none' : '';
}

async function setMailMode(mode) {
  const prev = MAIL_SETTINGS.mode;
  try {
    const resp = await api('/api/mail-settings', 'PUT', { mode });
    if (!resp.success) throw new Error(resp.error || '切换失败');
    MAIL_SETTINGS.mode = mode;
    const transportSel = g('mail-transport-select');
    if (transportSel) transportSel.style.display = mode === 'real' ? '' : 'none';
    renderMailModeWarning();
  } catch (e) {
    alert(`切换邮件模式失败: ${e.message}`);
    const sel = g('mail-mode-select');
    if (sel) sel.value = prev;
  }
}

// ── Level 配置（kycLevelIndividual / kycLevelCompany / TR Level 候选列表）─────
// Level Config (kycLevelIndividual / kycLevelCompany / TR Level candidate list)
// 此前只能在 .env 里改、改完要重启进程；现在存数据库，供「TR环境配置 → Level 配置」页读写，
// 系统里创建 Applicant/生成 Travel Rule WebSDK Token 的地方都已改为读这份配置。
// Previously only changeable in .env with a process restart; now stored in the database, read/written
// by the "TR Environment Config -> Level Config" page — every place in the system that creates an
// Applicant/generates a Travel Rule WebSDK Token now reads this configuration instead.
async function loadLevelSettings() {
  try {
    const d = await api('/api/level-settings');
    if (!d.success) return;
    g('lvl-kyc-individual').value  = d.data.kycLevelIndividual || '';
    g('lvl-kyc-company').value     = d.data.kycLevelCompany || '';
    g('lvl-tr-names').value        = (d.data.trLevelNames || []).join(', ');
    g('lvl-completion-email').value = d.data.completionNotifyEmail || '';
  } catch {}
}

async function saveLevelSettings() {
  const kycLevelIndividual  = v('lvl-kyc-individual');
  const kycLevelCompany     = v('lvl-kyc-company');
  const trLevelNames        = v('lvl-tr-names');
  const completionNotifyEmail = v('lvl-completion-email'); // 可为空——留空代表不发送完成通知邮件 / may be empty — empty means don't send the completion notification email
  if (!kycLevelIndividual || !kycLevelCompany || !trLevelNames) {
    alert('kycLevelIndividual / kycLevelCompany / TR Level 候选列表均不能为空');
    return;
  }
  try {
    const d = await api('/api/level-settings', 'PUT', { kycLevelIndividual, kycLevelCompany, trLevelNames, completionNotifyEmail });
    show('lvl-res', d, d.success ? 'ok' : 'er');
    if (d.success) {
      // 后端按逗号拆分/去空白/去重空项后原样回显，回填一次让输入框展示的格式与实际存储值一致
      // The backend echoes back the value after splitting on commas/trimming/dropping empty entries —
      // re-filling the input so its displayed format matches what was actually stored
      g('lvl-tr-names').value = (d.data.trLevelNames || []).join(', ');
      g('lvl-completion-email').value = d.data.completionNotifyEmail || '';
    }
  } catch (e) { show('lvl-res', { error: e.message }, 'er'); }
}

async function setMailTransport(transport) {
  const prev = MAIL_SETTINGS.realTransport;
  try {
    const resp = await api('/api/mail-settings/real-transport', 'PUT', { transport });
    if (!resp.success) throw new Error(resp.error || '切换失败');
    MAIL_SETTINGS.realTransport = transport;
    MAIL_SETTINGS.realConfigured = transport === 'graph' ? MAIL_SETTINGS.graphConfigured : MAIL_SETTINGS.smtpConfigured;
    renderMailModeWarning();
  } catch (e) {
    alert(`切换投递方式失败: ${e.message}`);
    const sel = g('mail-transport-select');
    if (sel) sel.value = prev;
  }
}

function credentialLabel(c) {
  return `${c.env === 'production' ? '🔴' : '🧪'} ${c.label || c.clientId} (${c.clientId}/${c.env})${c.isDefault ? ' ⭐默认' : ''}`;
}

// "2.5 合规处理"/"入金检查"/"交易查询"整簇路由都靠拼 query string 传参（不像手动出入金三个
// 入口那样传 JSON body），统一用这个小工具拼出 topBarCredentialId 片段，避免每处调用都重复
// `currentCredentialId ? '&topBarCredentialId='+currentCredentialId : ''` 这行样板代码。
// The entire "2.5 compliance handling"/"inbound check"/"transaction query" route cluster passes
// params by building a query string (unlike the three manual outbound/inbound entry points, which
// send a JSON body) — this small helper centralizes building the topBarCredentialId fragment, so
// every call site doesn't repeat the same
// `currentCredentialId ? '&topBarCredentialId='+currentCredentialId : ''` boilerplate.
function credQS() {
  return currentCredentialId ? `&topBarCredentialId=${encodeURIComponent(currentCredentialId)}` : '';
}

function renderCredentialBar() {
  const sel = g('topbar-credential');
  if (!sel) return;
  const opts = ['<option value="">（未指定，使用系统默认/静态配置）</option>']
    .concat(CREDENTIALS.map(c => `<option value="${c.id}">${credentialLabel(c)}</option>`));
  sel.innerHTML = opts.join('');
  sel.value = currentCredentialId;
}

function selectTopBarCredential() {
  currentCredentialId = v('topbar-credential') || '';
  if (currentCredentialId) localStorage.setItem('tr_credentialId', currentCredentialId);
  else localStorage.removeItem('tr_credentialId');
  const cred = CREDENTIALS.find(c => String(c.id) === String(currentCredentialId));
  // 选中具体凭证 -> 用它的 env；选回"未指定" -> 退回系统默认环境（与改造前行为一致）
  // A specific credential selected -> uses its env; back to "unspecified" -> falls back to the
  // system default environment (matching pre-existing behavior)
  currentEnv = cred ? cred.env : (META.defaultEnv || 'sandbox');
  renderEnvBar();
  loadApplicantOptions('out');
  loadApplicantOptions('in');
  loadDirectSubmitHistory();
}

// ── ⚙️ Sumsub 凭证设置面板（右上角齿轮按钮）────────────────
// Sumsub credential settings panel (top-right gear button)
let _credAdminList = [];

function openCredentialSettings() {
  g('cred-modal').style.display = 'flex';
  resetCredentialForm();
  renderCredentialSettingsList();
}

function closeCredentialSettings() {
  g('cred-modal').style.display = 'none';
}

function resetCredentialForm() {
  g('cred-form-id').value = '';
  g('cred-clientid').value = '';
  g('cred-clientid').disabled = false;
  g('cred-env').value = 'sandbox';
  g('cred-env').disabled = false;
  g('cred-label').value = '';
  g('cred-apiurl').value = '';
  g('cred-apptoken').value = '';
  g('cred-apptoken').placeholder = 'appToken';
  g('cred-secretkey').value = '';
  g('cred-secretkey').placeholder = 'secretKey';
  g('cred-webhooksecret').value = '';
  g('cred-webhooksecret').placeholder = '选填，Sumsub Dashboard 里该 App 配置的 webhook secret';
  g('cred-isdefault').checked = false;
  g('cred-test-res').innerHTML = '';
  g('cred-form-title').textContent = '➕ 新增凭证';
}

async function renderCredentialSettingsList() {
  const resp = await api('/api/tr/credentials');
  _credAdminList = resp.success ? (resp.data || []) : [];
  const box = g('cred-list');
  if (!_credAdminList.length) {
    box.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:8px 0">暂无已配置凭证，使用下方表单新增</div>';
    return;
  }
  box.innerHTML = _credAdminList.map(c => `
    <div class="tli" style="justify-content:space-between;align-items:center">
      <div>
        <div>${credentialLabel(c)}${c.isActive ? '' : ' <span style="color:#ef4444;font-weight:700">（已停用）</span>'}</div>
        <div class="tltime">appToken ${c.appTokenMasked} · secretKey ${c.secretKeyMasked || '-'} · webhookSecret ${c.webhookSecretConfigured ? '已配置' : '未配置'} · apiUrl ${c.apiUrl}</div>
      </div>
      <div style="display:flex;gap:6px;flex-shrink:0">
        <button type="button" class="btn g" style="padding:4px 10px;font-size:11px" onclick="editCredential(${c.id})">编辑</button>
        <button type="button" class="btn ${c.isActive ? 'd' : 's'}" style="padding:4px 10px;font-size:11px" onclick="toggleCredentialActive(${c.id}, ${!c.isActive})">${c.isActive ? '停用' : '启用'}</button>
        <button type="button" class="btn d" style="padding:4px 10px;font-size:11px" onclick="deleteCredential(${c.id})">🗑️ 删除</button>
      </div>
    </div>
  `).join('');
}

// 硬删除一条凭证（与上面"停用"的软删除不同，删除后无法恢复）。若该凭证仍被某个 Fireblocks
// workspace 绑定，后端因外键约束会返回错误——这里直接把后端返回的中文提示透传给用户，
// 不额外做绑定检查（避免前后端各维护一套判断逻辑）。
// Hard-deletes a credential (distinct from the "deactivate" soft-delete above — irreversible once
// done). If the credential is still bound to a Fireblocks workspace, the backend's foreign-key
// constraint rejects it — the backend's Chinese-language error message is surfaced to the user
// as-is rather than duplicating the binding check on the frontend.
async function deleteCredential(id) {
  const c = _credAdminList.find(x => x.id === id);
  if (!c) return;
  const ok = confirmTwice(
    `确定要删除凭证「${credentialLabel(c)}」吗？`,
    '此操作不可撤销，删除后该凭证将从系统中永久移除。若仍被 Fireblocks Workspace 绑定则会删除失败，请确认。'
  );
  if (!ok) return;
  const d = await api(`/api/tr/credentials/${id}`, 'DELETE');
  if (!d.success) { alert('删除失败: ' + JSON.stringify(d.error)); return; }
  await renderCredentialSettingsList();
  await loadCredentials();
  await loadFbWorkspaceList();
}

function editCredential(id) {
  const c = _credAdminList.find(x => x.id === id);
  if (!c) return;
  g('cred-form-id').value = c.id;
  // clientId/env 是 UNIQUE(client_id, env) 约束的一部分，创建后不可改（见 sumsub-credential-service.js
  // 的 update() 从不接受这两个字段），编辑态直接禁用输入框，避免误以为能改
  // clientId/env are part of the UNIQUE(client_id, env) constraint and immutable after creation
  // (sumsub-credential-service.js's update() never accepts these two fields) — disable the inputs
  // while editing so it's clear they can't be changed
  g('cred-clientid').value = c.clientId;
  g('cred-clientid').disabled = true;
  g('cred-env').value = c.env;
  g('cred-env').disabled = true;
  g('cred-label').value = c.label || '';
  g('cred-apiurl').value = c.apiUrl || '';
  g('cred-apptoken').value = '';
  g('cred-apptoken').placeholder = `留空则不修改（当前 ${c.appTokenMasked}）`;
  g('cred-secretkey').value = '';
  g('cred-secretkey').placeholder = `留空则不修改（当前 ${c.secretKeyMasked || '-'}）`;
  g('cred-webhooksecret').value = '';
  g('cred-webhooksecret').placeholder = c.webhookSecretConfigured ? '留空则不修改（已配置）' : '选填，留空代表不配置';
  g('cred-isdefault').checked = !!c.isDefault;
  g('cred-form-title').textContent = `✏️ 编辑凭证 #${c.id}`;
}

async function toggleCredentialActive(id, active) {
  const d = await api(`/api/tr/credentials/${id}`, 'PATCH', { isActive: active });
  if (!d.success) { alert('操作失败: ' + JSON.stringify(d.error)); return; }
  await renderCredentialSettingsList();
  await loadCredentials();
  await loadFbWorkspaceList();
}

async function submitCredentialForm() {
  const id = v('cred-form-id');
  const body = {
    clientId: v('cred-clientid') || undefined,
    env: v('cred-env') || undefined,
    label: v('cred-label') || undefined,
    apiUrl: v('cred-apiurl') || undefined,
    appToken: v('cred-apptoken') || undefined,
    secretKey: v('cred-secretkey') || undefined,
    webhookSecret: v('cred-webhooksecret') || undefined,
    isDefault: g('cred-isdefault').checked,
  };
  if (!id && (!body.clientId || !body.env || !body.appToken || !body.secretKey)) {
    alert('新增凭证需要填写 clientId / env / appToken / secretKey');
    return;
  }
  const d = id
    ? await api(`/api/tr/credentials/${id}`, 'PATCH', body)
    : await api('/api/tr/credentials', 'POST', body);
  if (!d.success) { alert('保存失败: ' + JSON.stringify(d.error)); return; }
  resetCredentialForm();
  await renderCredentialSettingsList();
  await loadCredentials();
  await loadFbWorkspaceList();
}

/** 测试凭证表单里当前填写的 appToken/secretKey 是否能通过 Sumsub 鉴权，不要求先保存 */
/** Tests whether the appToken/secretKey currently typed into the credential form can authenticate against Sumsub, without requiring it to be saved first */
async function testCredentialConnectivity() {
  const appToken  = v('cred-apptoken');
  const secretKey = v('cred-secretkey');
  const apiUrl    = v('cred-apiurl');
  const resEl = g('cred-test-res');
  if (!appToken || !secretKey) {
    resEl.innerHTML = '<span style="font-size:12px;color:#991b1b">请先填写 App Token 和 Secret Key</span>';
    return;
  }
  resEl.innerHTML = '<span style="font-size:12px;color:#9ca3af">测试中...</span>';
  try {
    const d = await api('/api/tr/credentials/test-connectivity', 'POST', { appToken, secretKey, apiUrl: apiUrl || undefined });
    if (!d.success) { resEl.innerHTML = `<span style="font-size:12px;color:#991b1b">❌ ${d.error || '测试失败'}</span>`; return; }
    if (d.data.ok) {
      resEl.innerHTML = '<span style="font-size:12px;color:#059669">✅ 连接正常，凭证有效</span>';
    } else {
      const detail = typeof d.data.error === 'string' ? d.data.error : JSON.stringify(d.data.error);
      resEl.innerHTML = `<span style="font-size:12px;color:#991b1b">❌ 鉴权失败${d.data.status ? ` (${d.data.status})` : ''}：${detail}</span>`;
    }
  } catch (e) {
    resEl.innerHTML = `<span style="font-size:12px;color:#991b1b">❌ ${e.message}</span>`;
  }
}

async function loadMeta() {
  try {
    const resp = await api('/api/tr/meta');
    if (resp.success) META = resp.data;
  } catch {}
  currentEnv = META.defaultEnv || 'sandbox';
  renderEnvBar();
  renderLevelSelect('o');
  renderLevelSelect('i');
  renderLevelSelect('ds');
  loadApplicantOptions('out');
  loadApplicantOptions('in');
  loadDirectSubmitHistory();
  await loadCredentials();
}

// ── 数据库已批准 Applicant 下拉（发送方/受益人选择） ──────
// Approved-applicant dropdown from the database (sender/beneficiary selection)
// 数据库未配置或查询失败时接口返回空数组，下拉框保持仅有"手动输入"选项，不影响现有手动填写流程
// If the database isn't configured or the query fails, the API returns an empty array; the dropdown keeps only the "manual entry" option and the existing manual-fill flow is unaffected
async function loadApplicantOptions(direction) {
  const selectId = direction === 'out' ? 'o-applicant-select' : 'i-applicant-select';
  const sel = g(selectId);
  if (!sel) return;
  try {
    const resp = await api(`/api/tr/applicants?env=${currentEnv}`);
    const items = resp.success ? (resp.data?.items || []) : [];
    const opts = ['<option value="">— 手动输入 userId —</option>'];
    items.forEach(it => {
      const name = it.applicant_type === 'company'
        ? (it.info?.companyName || it.external_user_id)
        : [it.info?.firstName, it.info?.lastName].filter(Boolean).join(' ') || it.external_user_id;
      const label = `${it.applicant_type === 'company' ? '🏢' : '🧑'} ${name} (${it.external_user_id})`;
      opts.push(`<option value="${it.external_user_id}" data-type="${it.applicant_type}" data-info='${JSON.stringify(it.info || {})}'>${label}</option>`);
    });
    sel.innerHTML = opts.join('');
  } catch { /* 静默失败，保留仅"手动输入"选项 */ /* Fail silently, keep only the "manual entry" option */ }
}

function onSelectApplicant(direction) {
  const selectId = direction === 'out' ? 'o-applicant-select' : 'i-applicant-select';
  const sel = g(selectId);
  const opt = sel?.selectedOptions?.[0];
  if (!opt || !opt.value) return;

  if (direction === 'in') {
    g('i-uid').value = opt.value;
    return;
  }

  // 出金：同时回填客户类型与基础信息，供 Step 0 校验时展示（Step 0 仍会正常调用
  // 检查/创建 Applicant，只是会发现该 userId 已存在，直接复用，不产生新记录）
  // Outbound: also backfill customer type and basic info for display during Step 0 validation (Step 0 still calls
  // check/create Applicant as normal, but it will find the userId already exists and just reuse it, without creating a new record)
  g('o-uid').value = opt.value;
  const type = opt.dataset.type || 'individual';
  const info = opt.dataset.info ? JSON.parse(opt.dataset.info) : {};
  const radio = document.querySelector(`input[name=o-app-type][value="${type}"]`);
  if (radio) { radio.checked = true; onOutTypeChange(); }
  if (type === 'company') {
    if (info.companyName)       g('o-cname').value    = info.companyName;
    if (info.registrationNumber) g('o-creg').value     = info.registrationNumber;
    if (info.country)           g('o-ccountry').value  = info.country;
  } else {
    if (info.firstName) g('o-fname').value   = info.firstName;
    if (info.lastName)  g('o-lname').value   = info.lastName;
    if (info.country)   g('o-country').value = info.country;
  }
}

// ── Step 1：发送方钱包地址改为从本公司客户已绑定的 Vault/地址中选择 ─────
// Step 1: the sender wallet address is now selected from a company client's bound Vault/addresses
// _outSenderVaultCache 缓存当前所选客户所属 Workspace 的 Vault 地址缓存（fireblocks_vault_addresses），
// 用来在选中某个已绑定钱包后，查出该地址权威的 asset_id，同时回填币种/链——不直接信任
// travel_rule_company_client_vaults 绑定行自己存的 currency_code/crypto_chain（可能是绑定时手工
// 填写的，未必和 Fireblocks 实际同步的资产一致），而是以缓存表为准。
// _outSenderVaultCache caches the currently selected client's Workspace's Vault address cache
// (fireblocks_vault_addresses), used to look up the authoritative asset_id for a selected bound
// wallet and backfill currency/chain from it — rather than trusting the currency_code/crypto_chain
// stored directly on the travel_rule_company_client_vaults binding row (which may have been
// hand-typed at bind time and might not match what's actually synced from Fireblocks), the cache
// table is treated as the source of truth.
let _outSenderVaultCache = [];

async function onSelectOutSenderClient() {
  const clientId = v('o-sender-client-select');
  const walletSel = g('o-sender-wallet-select');
  walletSel.innerHTML = '<option value="">— 请先选择发送方 —</option>';
  _outSenderVaultCache = [];
  if (!clientId) return;

  const client = _companyClients.find(c => String(c.id) === String(clientId));
  if (!client) return;
  // 同时回填 userId——本公司客户即对应一个 Sumsub externalUserId，Step 1 的 userId 输入框与
  // Step 0 共用（见页面顶部说明），选中发送方后没有理由还要求再手填一遍
  // Also backfills userId — a company client corresponds to a Sumsub externalUserId, and Step 1's
  // userId input is shared with Step 0 (see the page's top info text); once a sender is selected
  // there's no reason to still require typing it again
  g('o-uid').value = client.external_user_id || '';

  walletSel.innerHTML = '<option value="">加载中...</option>';
  try {
    const [bindingsResp, cacheResp] = await Promise.all([
      api(`/api/company-clients/${clientId}/vaults`),
      api(`/api/fireblocks/vault-addresses?workspaceId=${encodeURIComponent(client.fireblocks_workspace_id)}&pageSize=500`),
    ]);
    const bindings = bindingsResp.success ? (bindingsResp.data || []).filter(b => b.address) : [];
    _outSenderVaultCache = cacheResp.success ? (cacheResp.data || []) : [];
    if (!bindings.length) {
      walletSel.innerHTML = '<option value="">该客户尚未绑定任何钱包地址（见「公司出金自动化」页的 Vault/Payment 绑定）</option>';
      return;
    }
    walletSel.innerHTML = '<option value="">— 请选择 —</option>'
      + bindings.map(b => `<option value="${b.id}" data-address="${b.address}" data-vault="${b.fireblocks_vault_account_id || ''}">${b.address}${b.currency_code ? ` (${b.currency_code})` : ''}</option>`).join('');
  } catch {
    walletSel.innerHTML = '<option value="">加载失败，请重试</option>';
  }
}

function onSelectOutSenderWallet() {
  const opt = g('o-sender-wallet-select')?.selectedOptions?.[0];
  if (!opt || !opt.value) return;
  const address = opt.dataset.address;
  const vaultAccountId = opt.dataset.vault;
  g('o-from').value = address;

  // 优先按 (vaultAccountId, address) 精确匹配缓存行，匹配不到（例如绑定时没有记录 vaultAccountId）
  // 再退回只按 address 匹配；asset_id 同时填充币种(currencyCode)和链(cryptoChain) 两个字段——与
  // company-client-service.js 的 bindVaultAddressesFromCache() 用的是同一条"原生资产场景下链与
  // 币种同名"兜底约定
  // Prefers an exact match on the cache row by (vaultAccountId, address); falls back to matching by
  // address alone if that misses (e.g. the binding never recorded a vaultAccountId); asset_id fills
  // both currencyCode and cryptoChain — the same "chain equals currency for native-asset scenarios"
  // fallback convention used by bindVaultAddressesFromCache() in company-client-service.js
  const cached = _outSenderVaultCache.find(a => a.address === address && vaultAccountId && String(a.vault_account_id) === String(vaultAccountId))
              || _outSenderVaultCache.find(a => a.address === address);
  if (cached?.asset_id) {
    g('o-cur').value = cached.asset_id;
    g('o-chain').value = cached.asset_id;
  }
}

// 运行环境不再由用户直接点选：改为完全由顶部"🔑 Sumsub 凭证"下拉框的选择结果决定——
// 选中某条凭证时取其 env（sandbox/production）；选回"未指定"时退回 META.defaultEnv
// （系统默认凭证/静态 .env 兜底，与改造前未选凭证时的行为一致）。currentEnv 因此变成一个纯派生值，
// 唯一的写入点是 selectTopBarCredential()，这里只负责按 currentEnv 当前值渲染只读展示。
// The runtime environment is no longer directly clickable by the user — it's now entirely
// determined by the selection in the top "🔑 Sumsub Credential" dropdown: picking a credential uses
// its env (sandbox/production); switching back to "unspecified" falls back to META.defaultEnv (the
// system default credential/static .env fallback, matching the pre-existing behavior when no
// credential was selected). currentEnv is therefore a purely derived value now, written only from
// selectTopBarCredential(); this function just renders the read-only display for whatever
// currentEnv currently is.
function renderEnvBar() {
  const el = g('env-options-bar');
  const meta = (META.environments || []).find(e => e.key === currentEnv);
  const unconfiguredWarning = (!currentCredentialId && meta && !meta.configured) ? ' ⚠️未配置' : '';
  el.innerHTML = `
    <span class="bdg ${currentEnv === 'production' ? 'bdg-prod' : 'bdg-sb'}">
      ${currentEnv === 'production' ? '🔴' : '🧪'} ${currentEnv.toUpperCase()}${unconfiguredWarning}
    </span>
    <span style="font-size:11px;color:#9ca3af">（由左侧所选 Sumsub 凭证决定；未选择凭证时使用系统默认环境）</span>`;
  updateEnvBadge();
}

function updateEnvBadge() {
  const b = g('env-badge');
  b.textContent = currentEnv.toUpperCase();
  b.className = `bdg ${currentEnv === 'production' ? 'bdg-prod' : 'bdg-sb'}`;
  g('prod-warning-bar').style.display = currentEnv === 'production' ? 'inline-block' : 'none';
}

function renderLevelSelect(prefix) {
  const sel = g(`${prefix}-lvl-select`);
  if (!sel) return;
  const opts = (META.levelNames || ['travel-rule-sdk']).map(l => `<option value="${l}">${l}</option>`);
  opts.push('<option value="__custom__">✏️ 自定义...</option>');
  sel.innerHTML = opts.join('');
  onLevelChange(prefix);
}

function onLevelChange(prefix) {
  const isCustom = g(`${prefix}-lvl-select`).value === '__custom__';
  g(`${prefix}-lvl-custom-col`).style.display = isCustom ? 'block' : 'none';
}

function getLevel(prefix) {
  const sel = g(`${prefix}-lvl-select`)?.value;
  return sel === '__custom__' ? v(`${prefix}-lvl-custom`) : (sel || '');
}

function confirmProd() {
  if (currentEnv !== 'production') return true;
  return confirm('⚠️ 即将对 Production 生产环境执行操作，将产生真实的 Sumsub 记录。确认继续？');
}

// ── 出金：客户类型 / Applicant 信息 ─────────────────────
// Outbound: customer type / Applicant info
function onOutTypeChange() {
  const isCompany = getOutApplicantType() === 'company';
  g('o-individual-fields').style.display = isCompany ? 'none' : 'flex';
  g('o-company-fields').style.display    = isCompany ? 'flex' : 'none';
}

function getOutApplicantType() {
  return document.querySelector('input[name=o-app-type]:checked')?.value || 'individual';
}

function getOutApplicantInfo() {
  const info = {};
  if (getOutApplicantType() === 'company') {
    if (v('o-cname'))    info.companyName       = v('o-cname');
    if (v('o-creg'))     info.registrationNumber = v('o-creg');
    if (v('o-ccountry')) info.country            = v('o-ccountry');
  } else {
    if (v('o-fname'))   info.firstName = v('o-fname');
    if (v('o-lname'))   info.lastName  = v('o-lname');
    if (v('o-country')) info.country   = v('o-country');
  }
  return info;
}

// ── 出金：Applicant 检查/创建 + KYC WebSDK ──────────────
// Outbound: Applicant check/create + KYC WebSDK
const kycTokens = { out: null };
// 记录 Step 0 实际确认过的 applicant，Step 2 强制复用这一条，不允许自行创建
// Records the applicant actually confirmed in Step 0; Step 2 is forced to reuse this one and may not create its own
const confirmedApplicant = { out: null };

async function checkOrCreateApplicant() {
  if (!v('o-uid')) { alert('请填写 userId'); return; }
  if (!confirmProd()) return;

  const body = {
    userId       : v('o-uid'),
    applicantType: getOutApplicantType(),
    applicantInfo: getOutApplicantInfo(),
    env          : currentEnv,
  };
  show('o-applicant-res', { status: '处理中...' }, 'info');
  try {
    const d = await api('/api/tr/kyc/access-token', 'POST', body);
    show('o-applicant-res', d, d.success ? 'ok' : 'er');
    if (d.success) {
      kycTokens.out = d.data?.token || null;
      g('btn-kyc').disabled = !kycTokens.out;
      confirmedApplicant.out = { userId: v('o-uid'), id: d.data?.applicantId || null };
      const msg = d.data?.created
        ? `✅ Applicant 已创建 (id=${d.data.applicantId}, level=${d.data.levelName})`
        : `♻️ Applicant 已存在 (id=${d.data.applicantId})，复用现有记录`;
      addEv('o-tl', msg, 'g');
    } else {
      confirmedApplicant.out = null;
      addEv('o-tl', `❌ Applicant 检查/创建失败：${JSON.stringify(d.error)}`, 'r');
    }
  } catch(e) { show('o-applicant-res', {error: e.message}, 'er'); }
}

async function launchKycSDK() {
  const token = kycTokens.out;
  if (!token) { alert('请先获取 KYC Token'); return; }
  g('o-kyc-sdk-card').style.display = 'block';
  addEv('o-tl', '▶️ 正在启动 KYC WebSDK...', 'b');
  try {
    window.snsWebSdk
      .init(token, async () => { await checkOrCreateApplicant(); return kycTokens.out; })
      .withConf({ lang: 'zh' })
      .withOptions({ addViewportTag: false, adaptIframeHeight: true })
      .on('idCheck.onStepCompleted', p => addEv('o-tl', `✅ KYC 步骤完成：${p?.idDocType || JSON.stringify(p)}`, 'g'))
      .on('idCheck.onApplicantStatusChanged', p => addEv('o-tl', `🔄 KYC 状态变更：${p?.reviewStatus || JSON.stringify(p)}`, 'y'))
      .on('idCheck.onApplicantSubmitted', () => addEv('o-tl', '📤 KYC 信息已提交', 'g'))
      .on('idCheck.onError', e => addEv('o-tl', `❌ KYC SDK 错误：${JSON.stringify(e)}`, 'r'))
      .build()
      .launch('#out-kyc-sdk');
  } catch(e) {
    addEv('o-tl', `❌ KYC WebSDK 启动失败：${e.message}`, 'r');
  }
}

// ── 出金：机构间信息（originatorVasp / beneficiaryVasp，选填，非官方字段）──
// Outbound: institutional info (originatorVasp / beneficiaryVasp, optional, non-official field)
function readVaspSide(prefix) {
  const vasp = {};
  if (v(`${prefix}-name`))    vasp.name               = v(`${prefix}-name`);
  if (v(`${prefix}-id`))      vasp.internalId         = v(`${prefix}-id`);
  if (v(`${prefix}-country`)) vasp.country            = v(`${prefix}-country`);
  if (v(`${prefix}-reg`))     vasp.registrationNumber = v(`${prefix}-reg`);
  if (v(`${prefix}-lic`))     vasp.licenseAuthority   = v(`${prefix}-lic`);
  if (v(`${prefix}-url`))     vasp.url                = v(`${prefix}-url`);
  return Object.keys(vasp).length ? vasp : null;
}

function getOutVaspPayload() {
  const originatorVasp  = readVaspSide('o-ovasp');
  const beneficiaryVasp = readVaspSide('o-bvasp');
  if (!originatorVasp && !beneficiaryVasp) return null;
  return {
    ...(originatorVasp  ? { originatorVasp }  : {}),
    ...(beneficiaryVasp ? { beneficiaryVasp } : {}),
  };
}

// ── 出金 init ─────────────────────────────────────────
// Outbound init
async function initOut() {
  if (!confirmProd()) return;

  // Step 0 与 Step 1 代码上相互独立：本步骤（Travel Rule SDK Token）不包含任何 Applicant 创建或检查逻辑，
  // 直接把填写的 userId 原样传给 Sumsub SDK Init——该 userId 对应的 Applicant 是否存在、是否需要创建，
  // 完全交由 Sumsub 自行处理，不受本项目干预。若 Step 0 已确认过同一 userId 的 Applicant，这里仅传其 id
  // 供后端只读回显，属于可选便利，不是必需前提
  // Step 0 and Step 1 are independent in code: this step (Travel Rule SDK Token) contains no
  // Applicant-creation or lookup logic of its own — it passes the filled-in userId straight through
  // to Sumsub's SDK Init as-is. Whether an Applicant exists for that userId, and whether one needs to
  // be created, is entirely up to Sumsub to handle; this project does not intervene. If Step 0 already
  // confirmed an Applicant for the same userId, its id is passed here purely for a read-only echo on
  // the backend — an optional convenience, not a precondition
  const confirmed = confirmedApplicant.out;
  const reuseApplicantId = (confirmed && confirmed.userId === v('o-uid')) ? confirmed.id : null;

  const body = {
    userId      : v('o-uid'),
    ttlInSecs   : parseInt(v('o-ttl')) || 3600,
    applicantWalletAddress    : v('o-from'),
    counterpartyWalletAddress : v('o-to'),
    amount      : parseFloat(v('o-amt')) || 0,
    currencyCode: v('o-cur') || 'ETH',
    env         : currentEnv,
    // 凭证解析只看页面顶部选择 + 系统默认（2026-08-08 用户明确约定：手动/页面操作事件一律以
    // 顶部凭证选择为准，不再支持表单内单独覆盖），见 sumsub-credential-resolver.js
    topBarCredentialId: currentCredentialId || undefined,
  };
  if (reuseApplicantId) body.applicantId = reuseApplicantId;
  if (v('o-chain'))  body.cryptoChain = v('o-chain');
  if (v('o-txnid'))  body.txnId       = v('o-txnid');
  if (getLevel('o')) body.levelName   = getLevel('o');
  if (v('o-email'))  body.email       = v('o-email');
  if (v('o-name'))   body.name        = v('o-name');
  const vasp = getOutVaspPayload();
  if (vasp) body.vasp = vasp;

  try {
    const d = await api('/api/tr/init/out', 'POST', body);
    show('o-res', d, d.success ? 'ok' : 'er');
    if (d.success && d.data?.token) {
      tokens.out = d.data.token;
      g('btn-out').disabled = false;
      addEv('o-tl', `✅ Token 获取成功，有效 ${v('o-ttl')}s`, 'g');
      if (d.data._applicant) {
        const a = d.data._applicant;
        addEv('o-tl', `♻️ 关联 Step 0 已确认的 Applicant (id=${a.id}, type=${a.type})`, 'g');
      }
      if (d.data._emailSent) addEv('o-tl', `📧 SDK 链接已自动发送至 ${v('o-email')}`, 'g');
      if (d.data.link) addEv('o-tl', `🔗 WebSDK 链接：${d.data.link}`, 'b');
    } else {
      addEv('o-tl', `❌ 失败：${JSON.stringify(d.error)}`, 'r');
    }
  } catch(e) { show('o-res', {error:e.message}, 'er'); }
}

// ── 手动提交出金 Travel Rule 记录（跳过 SDK，即"直接提交"卡片/"手动出金"）──────
// Manually submit an outbound Travel Rule record (skips the SDK — the "direct submit" card / "manual outbound")
// 对应 Sumsub POST /resources/kyt/txns；与 Step 0/Step 1（SDK 流程）完全独立
// Maps to Sumsub POST /resources/kyt/txns; fully independent from Step 0/Step 1 (the SDK flow)
function onScenarioChange() {
  const [appType, cpType] = v('ds-scenario').split('_');
  g('ds-app-individual-fields').style.display = appType === 'company' ? 'none' : 'flex';
  g('ds-app-company-fields').style.display    = appType === 'company' ? 'flex' : 'none';
  g('ds-cp-individual-fields').style.display  = cpType === 'company' ? 'none' : 'flex';
  g('ds-cp-company-fields').style.display     = cpType === 'company' ? 'flex' : 'none';
}

// 沙盒 Test VASP 场景专用测试值，触发对应的预期状态（见官方文档 test-outbound-data-exchange-in-sandbox）
// Sandbox Test VASP scenario-specific test values that trigger the corresponding expected status
// (see the official test-outbound-data-exchange-in-sandbox docs)
function applyDirectSubmitQuickFill() {
  const val = v('ds-quickfill');
  if (!val) return;
  if      (val === 'completed')                    g('ds-cp-wallet').value = '0x7DF6AF1C17AC9F86F8B3FBBC25253B8B5DF2F3A1';
  else if (val === 'awaitingCounterparty')          g('ds-cp-wallet').value = '0x5BB23977B6E52A7C79BCC5E55F1655B7A69C7622-12345';
  else if (val === 'unconfirmedOwnership')          g('ds-cp-wallet').value = '0X7B1E4CFE1659FB2FF41E70C89BC03A92895C76FE';
  else if (val === 'counterpartyVaspNotReachable')  g('ds-cp-vasp').value   = '683584cd36898664230ee173';
  else if (val === 'counterpartyVaspNotFound')     { g('ds-cp-pmtype').value = 'unhostedWallet'; g('ds-cp-vasp').value = ''; }
}

function getDirectSubmitPayload() {
  const [appType, cpType] = v('ds-scenario').split('_');
  return {
    scenario: v('ds-scenario'),
    txnId: v('ds-txnid') || undefined,
    direction: 'out',
    env: currentEnv,
    levelName: getLevel('ds') || undefined,
    // 从「本公司客户」下拉框选中发送方时才有值（见 onSelectDirectSubmitSender()）——有值则后端
    // 改走"为已存在 Applicant 提交"接口；手动改过 externalUserId 后会被清空（见该输入框的
    // oninput），避免 applicantId 和实际填的 externalUserId 对不上
    // Only set when the sender was selected from the "our company clients" dropdown (see
    // onSelectDirectSubmitSender()) — when set, the backend switches to the "submit for existing
    // Applicant" endpoint; cleared if externalUserId is edited by hand afterward (see that input's
    // oninput), avoiding a mismatch between applicantId and the actually-submitted externalUserId
    applicantId: _dsSenderApplicantId || undefined,
    applicantType: appType,
    applicantExternalUserId: v('ds-app-uid'),
    applicantWallet: v('ds-app-wallet'),
    applicantFirstName: v('ds-app-fname'), applicantLastName: v('ds-app-lname'),
    applicantFirstNameEn: v('ds-app-fname-en') || undefined, applicantLastNameEn: v('ds-app-lname-en') || undefined,
    applicantFullName: v('ds-app-fullname'), applicantFullNameEn: v('ds-app-fullname-en') || undefined,
    applicantRegistrationNumber: v('ds-app-regnum') || undefined,
    applicantAddressCountry: v('ds-app-addrcountry') || undefined,
    counterpartyType: cpType,
    counterpartyWallet: v('ds-cp-wallet'),
    counterpartyFirstName: v('ds-cp-fname'), counterpartyLastName: v('ds-cp-lname'),
    counterpartyFirstNameEn: v('ds-cp-fname-en') || undefined, counterpartyLastNameEn: v('ds-cp-lname-en') || undefined,
    counterpartyFullName: v('ds-cp-fullname'), counterpartyFullNameEn: v('ds-cp-fullname-en') || undefined,
    counterpartyRegistrationNumber: v('ds-cp-regnum') || undefined,
    counterpartyAddressCountry: v('ds-cp-addrcountry') || undefined,
    counterpartyMemo: v('ds-cp-memo') || undefined,
    counterpartyVaspInternalId: v('ds-cp-vasp') || undefined,
    counterpartyPaymentMethodType: v('ds-cp-pmtype') || undefined,
    amount: v('ds-amount'), currencyCode: v('ds-currency'),
    cryptoChain: v('ds-chain') || undefined, contractAddress: v('ds-contract') || undefined,
    // 凭证解析只看页面顶部选择 + 系统默认（2026-08-08 用户明确约定：手动/页面操作事件一律以
    // 顶部凭证选择为准，不再支持表单内单独覆盖/按本公司客户 Workspace 绑定自动反查），服务端
    // 都拿不到时退回上面的 env 字段 + 系统默认凭证/静态 .env 配置，见 sumsub-credential-resolver.js
    topBarCredentialId: currentCredentialId || undefined,
  };
}

// 尝试从直接提交的响应中探测状态字段，用于判断是否可能需要人工介入（走 WebSDK 补充验证）。
// Sumsub 官方文档未明确说明该接口成功响应中状态字段的确切位置，这里做尽量宽松的多路径探测；
// 探测不到时也始终保留下方"启动 WebSDK"按钮作为手动兜底，不依赖此检测是否命中。
// Attempts to detect a status field from the direct-submit response to flag possible manual
// intervention (falling back to the WebSDK). Sumsub's docs don't specify exactly where this field
// lives in the success response, so this probes several plausible paths as a best effort; the
// "Launch WebSDK" button below is always available as a manual fallback regardless of a hit here.
const DS_ACTION_NEEDED_STATUSES = [
  'awaitingCounterparty', 'unconfirmedOwnership', 'counterpartyVaspNotReachable',
  'counterpartyVaspNotFound', 'awaitingUser', 'onHold', 'pending',
];
function detectDirectSubmitStatus(resp) {
  const data = resp?.data || {};
  const candidates = [
    data.status,
    data.reviewStatus,
    data.review?.reviewStatus,
    data.data?.info?.status,
    data.travelRuleInfo?.status,
  ].filter(Boolean);
  const status = candidates[0] || null;
  return { status, needsAction: DS_ACTION_NEEDED_STATUSES.includes(status) };
}

async function submitDirectTravelRule() {
  if (!confirmProd()) return;
  const body = getDirectSubmitPayload();
  if (!body.applicantExternalUserId) { alert('请输入发送方 externalUserId'); return; }
  if (!body.applicantWallet)         { alert('请输入发送方钱包地址'); return; }
  if (!body.counterpartyWallet)      { alert('请输入受益人钱包地址'); return; }
  if (!body.amount)                  { alert('请输入金额'); return; }
  if (!body.currencyCode)            { alert('请输入币种'); return; }

  show('ds-res', { status: '处理中...' }, 'info');
  g('ds-intervention-hint').style.display = 'none';
  // 提交期间禁用按钮，防止误触双击/网络慢时重复点击并发发出两个请求——每次点击都会用新生成的
  // txnId 创建一条独立的 Sumsub Travel Rule 记录，没有幂等键去重，见项目对该问题的排查记录
  // Disable the button while the request is in flight, to prevent an accidental double-click or a
  // slow-network repeat click from firing two concurrent requests — each click creates an
  // independent Sumsub Travel Rule record under a freshly generated txnId with no idempotency key
  // to dedupe it, per this project's investigation of the issue
  const btn = g('btn-ds-submit');
  btn.disabled = true;
  try {
    const d = await api('/api/tr/direct-submit', 'POST', body);
    show('ds-res', d, d.success ? 'ok' : 'er');
    loadDirectSubmitHistory();

    if (d.success) {
      const { status, needsAction } = detectDirectSubmitStatus(d);
      if (needsAction) {
        g('ds-intervention-hint').style.display = 'block';
        g('ds-intervention-hint').textContent = `⚠️ 检测到状态「${status}」，该笔交易可能需要人工介入才能完成，请点击下方"启动 WebSDK"按钮补充验证。`;
      }
      // 提交成功后自动把本次的 txnId 带入下方"状态与合规处理"区块，并尝试立即查询一次状态
      // On success, auto-fills this submission's txnId into the "status & compliance handling"
      // section below and attempts an immediate status query
      const usedTxnId = d.data?._requestBody?.txnId;
      if (usedTxnId) {
        g('tr-status-tid').value = usedTxnId;
        queryTrStatusPanel().catch(() => {});
      }
    }
  } catch(e) { show('ds-res', {error:e.message}, 'er'); }
  finally { btn.disabled = false; }
}

// ── 直接提交场景下的 WebSDK 兜底：需要人工介入时用同一批发送方/受益人/金额信息 ──
// 重新生成 Travel Rule WebSDK Token，并复用 Step 1/3 已有的 WebSDK 启动/展示逻辑（launchSDK('out')）
// Fallback to the WebSDK for the direct-submit scenario: when manual intervention is needed,
// regenerates a Travel Rule WebSDK token using the same sender/beneficiary/amount info already
// filled in, and reuses Step 1/3's existing WebSDK launch/display logic (launchSDK('out'))
async function launchWebSdkForDirectSubmit() {
  if (!confirmProd()) return;
  const uid = v('ds-app-uid');
  if (!uid)                   { alert('请先填写发送方 externalUserId'); return; }
  if (!v('ds-app-wallet'))    { alert('请先填写发送方钱包地址'); return; }
  if (!v('ds-cp-wallet'))     { alert('请先填写受益人钱包地址'); return; }
  if (!v('ds-amount'))        { alert('请先填写金额'); return; }
  if (!v('ds-currency'))      { alert('请先填写币种'); return; }

  const body = {
    userId: uid,
    applicantWalletAddress: v('ds-app-wallet'),
    counterpartyWalletAddress: v('ds-cp-wallet'),
    amount: parseFloat(v('ds-amount')) || 0,
    currencyCode: v('ds-currency'),
    env: currentEnv,
    // 凭证解析只看页面顶部选择 + 系统默认，见 getDirectSubmitPayload() 同批注释
    topBarCredentialId: currentCredentialId || undefined,
  };
  if (v('ds-chain')) body.cryptoChain = v('ds-chain');
  if (v('ds-txnid'))  body.txnId      = v('ds-txnid');

  show('ds-res', { status: '正在获取 WebSDK Token...' }, 'info');
  try {
    const d = await api('/api/tr/init/out', 'POST', body);
    show('ds-res', d, d.success ? 'ok' : 'er');
    if (d.success && d.data?.token) {
      tokens.out = d.data.token;
      g('btn-out').disabled = false;
      addEv('o-tl', '🔓 已从"直接提交"表单获取 WebSDK Token，用于人工介入完成验证', 'b');
      launchSDK('out');
    }
  } catch(e) { show('ds-res', {error:e.message}, 'er'); }
}

// ── Travel Rule 状态与合规处理（onHold 后续处理：查询/同意/拒绝/生成 WebSDK） ──
// Travel Rule status & compliance handling (onHold follow-up: query/approve/reject/generate WebSDK)
// 对应 GET/POST /api/tr/txns/:txnId/{status,approve,reject,websdk-link,status-history}
// Maps to GET/POST /api/tr/txns/:txnId/{status,approve,reject,websdk-link,status-history}
function trStatusTxnId() {
  const tid = v('tr-status-tid');
  if (!tid) alert('请输入 Sumsub 交易 ID（kytTxnId）或提交时的 txnId');
  return tid;
}

async function queryTrStatusPanel() {
  const tid = trStatusTxnId();
  if (!tid) return;
  show('tr-status-res', { status: '查询中...' }, 'info');
  try {
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/status?env=${currentEnv}${credQS()}`);
    show('tr-status-res', d, d.success ? 'ok' : 'er');
  } catch(e) { show('tr-status-res', {error:e.message}, 'er'); }
  await renderTrStatusHistory(tid);
}

async function reviewTrTxn(reviewAnswer) {
  const tid = trStatusTxnId();
  if (!tid) return;
  const label = reviewAnswer === 'GREEN' ? '同意（GREEN）' : '拒绝（RED）';
  if (!confirm(`确认对交易 ${tid} 提交审核结果「${label}」？此操作会直接调用 Sumsub API，且通常不可撤销。`)) return;
  if (!confirmProd()) return;

  show('tr-action-res', { status: '提交中...' }, 'info');
  try {
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/${reviewAnswer === 'GREEN' ? 'approve' : 'reject'}?env=${currentEnv}${credQS()}`, 'POST');
    show('tr-action-res', d, d.success ? 'ok' : 'er');
  } catch(e) { show('tr-action-res', {error:e.message}, 'er'); }
  await renderTrStatusHistory(tid);
}

async function generateTrWebSdkLink() {
  const tid = trStatusTxnId();
  if (!tid) return;
  if (!confirmProd()) return;

  show('tr-action-res', { status: '生成中...' }, 'info');
  try {
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/websdk-link?env=${currentEnv}${credQS()}`, 'POST');
    show('tr-action-res', d, d.success ? 'ok' : 'er');
  } catch(e) { show('tr-action-res', {error:e.message}, 'er'); }
  await renderTrStatusHistory(tid);
}

const TR_STATUS_EVENT_LABELS = {
  webhook: '📩 Webhook', status_query: '🔍 查询状态',
  approve: '✅ 同意', reject: '❌ 拒绝', websdk_link: '🔓 生成 WebSDK',
};
async function renderTrStatusHistory(tid) {
  const box = g('tr-status-history');
  try {
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/status-history?env=${currentEnv}${credQS()}`);
    const items = d.success ? (d.data?.items || []) : [];
    if (!items.length) {
      box.innerHTML = '<div class="tli"><span class="dot x"></span><span style="color:#9ca3af">暂无状态记录</span></div>';
      return;
    }
    box.innerHTML = items.map(it => {
      // websdk_link 事件不填 webhook_type/review_status/review_answer，之前这里永远是空的——
      // 从 raw_payload 里补充发信结果（onHold 自动补救 2026-08-08 起会记录 emailSent/emailError，
      // 手动点卡片按钮生成的记录没有这两个字段，属于正常情况，不展示发信状态即可）
      // websdk_link events never populate webhook_type/review_status/review_answer, so this used to
      // always render blank for them — supplements it from raw_payload's send outcome (the automatic
      // onHold remediation has recorded emailSent/emailError there since 2026-08-08; records from
      // manually clicking the card's button won't have these two fields, which is expected — just
      // shows no send-status in that case)
      let detail = [it.webhook_type, it.review_status, it.review_answer].filter(Boolean).join(' · ');
      let dotClass = it.review_answer === 'GREEN' ? 'g' : it.review_answer === 'RED' ? 'r'
                   : it.event_type === 'websdk_link' ? 'y' : 'b';
      if (it.event_type === 'websdk_link' && it.raw_payload) {
        if (it.raw_payload.emailSent === true)  { detail = (detail ? detail + ' · ' : '') + '✅ 邮件已发送' + (it.raw_payload.emailTo ? ` (${it.raw_payload.emailTo})` : ''); }
        if (it.raw_payload.emailSent === false) { detail = (detail ? detail + ' · ' : '') + '❌ 邮件发送失败，需人工核对/补发'; dotClass = 'r'; }
      }
      const label = TR_STATUS_EVENT_LABELS[it.event_type] || it.event_type;
      return `<div class="tli"><span class="dot ${dotClass}"></span><span>[${new Date(it.created_at).toLocaleString()}] ${label}${detail ? ' — ' + detail : ''}</span></div>`;
    }).join('');
  } catch {
    box.innerHTML = '<div class="tli"><span class="dot x"></span><span style="color:#9ca3af">状态记录加载失败</span></div>';
  }
}

// 历史记录：selectedOption 的 value 是 _dsHistory 数组下标，选择后从 request_body 回填全部字段
// History: the selected option's value is an index into _dsHistory; selecting one auto-fills all fields from request_body
let _dsHistory = [];
async function loadDirectSubmitHistory() {
  const sel = g('ds-history-select');
  if (!sel) return;
  try {
    const resp = await api(`/api/tr/direct-submit/history?env=${currentEnv}`);
    _dsHistory = resp.success ? (resp.data?.items || []) : [];
    const opts = ['<option value="">— 不使用历史记录 —</option>'];
    _dsHistory.forEach((it, i) => {
      const appLabel = it.applicant_type === 'company'
        ? (it.applicant_info?.fullName || it.applicant_external_user_id || '')
        : [it.applicant_info?.firstName, it.applicant_info?.lastName].filter(Boolean).join(' ');
      const cpLabel = it.counterparty_type === 'company'
        ? (it.counterparty_info?.fullName || '')
        : [it.counterparty_info?.firstName, it.counterparty_info?.lastName].filter(Boolean).join(' ');
      const statusIcon = it.success ? '✅' : '❌';
      const label = `${statusIcon} [${new Date(it.created_at).toLocaleString()}] ${appLabel} → ${cpLabel} (${it.amount} ${it.currency_code})`;
      opts.push(`<option value="${i}">${label}</option>`);
    });
    sel.innerHTML = opts.join('');
  } catch { /* 静默失败，保留仅"不使用历史记录"选项 */ /* Fail silently, keep only the "don't use history" option */ }
}

function onSelectDirectSubmitHistory() {
  const idx = v('ds-history-select');
  if (idx === '') return;
  const record = _dsHistory[parseInt(idx)];
  if (!record) return;
  const body        = record.request_body || {};
  const applicant   = body.applicant || {};
  const counterparty = body.counterparty || {};
  const info        = body.info || {};

  g('ds-scenario').value = record.scenario || 'individual_individual';
  onScenarioChange();

  g('ds-app-uid').value         = applicant.externalUserId || '';
  g('ds-app-wallet').value      = applicant.paymentMethod?.accountId || '';
  g('ds-app-fname').value       = applicant.firstName || '';
  g('ds-app-lname').value       = applicant.lastName || '';
  g('ds-app-fname-en').value    = applicant.firstNameEn || '';
  g('ds-app-lname-en').value    = applicant.lastNameEn || '';
  g('ds-app-fullname').value    = applicant.fullName || '';
  g('ds-app-fullname-en').value = applicant.fullNameEn || '';
  g('ds-app-regnum').value      = applicant.registrationNumber || '';
  g('ds-app-addrcountry').value = applicant.address?.country || '';

  g('ds-cp-wallet').value       = counterparty.paymentMethod?.accountId || '';
  g('ds-cp-fname').value        = counterparty.firstName || '';
  g('ds-cp-lname').value        = counterparty.lastName || '';
  g('ds-cp-fname-en').value     = counterparty.firstNameEn || '';
  g('ds-cp-lname-en').value     = counterparty.lastNameEn || '';
  g('ds-cp-fullname').value     = counterparty.fullName || '';
  g('ds-cp-fullname-en').value  = counterparty.fullNameEn || '';
  g('ds-cp-regnum').value       = counterparty.registrationNumber || '';
  g('ds-cp-addrcountry').value  = counterparty.address?.country || '';
  g('ds-cp-memo').value         = counterparty.paymentMethod?.memo || '';
  g('ds-cp-vasp').value         = counterparty.institutionInfo?.internalId || '';
  g('ds-cp-pmtype').value       = counterparty.paymentMethod?.type || 'crypto';

  // 历史 txnId 通常已被 Sumsub 占用，留空让后端自动生成新的，避免重复提交冲突
  // The historical txnId is usually already taken on Sumsub's side; leave it blank so the backend
  // generates a fresh one, avoiding a duplicate-submission conflict
  g('ds-txnid').value    = '';
  g('ds-amount').value   = info.amount || '';
  g('ds-currency').value = info.currencyCode || '';
  g('ds-chain').value    = info.cryptoParams?.cryptoChain || '';
  g('ds-contract').value = info.cryptoParams?.contractAddress || '';

  addEv('o-tl', `📋 已从历史记录回填表单 (id=${record.id})`, 'b');
}

// ── 入金 init ─────────────────────────────────────────
// Inbound init
async function initIn() {
  const btid = v('i-btid');
  if (!btid) { alert('请填写 beneficiaryTxnId'); return; }
  if (!confirmProd()) return;

  const body = {
    userId           : v('i-uid'),
    ttlInSecs        : parseInt(v('i-ttl')) || 3600,
    beneficiaryTxnId : btid,
    env              : currentEnv,
    // 凭证解析只看页面顶部选择 + 系统默认，见 getDirectSubmitPayload() 同批注释
    topBarCredentialId: currentCredentialId || undefined,
  };
  if (getLevel('i')) body.levelName = getLevel('i');

  try {
    const d = await api('/api/tr/init/in', 'POST', body);
    show('i-res', d, d.success ? 'ok' : 'er');
    if (d.success && d.data?.token) {
      tokens.in = d.data.token;
      g('btn-in').disabled = false;
      addEv('i-tl', `✅ Token 获取成功（beneficiaryTxnId: ${btid}）`, 'g');
    } else {
      addEv('i-tl', `❌ 失败：${JSON.stringify(d.error)}`, 'r');
    }
  } catch(e) { show('i-res', {error:e.message}, 'er'); }
}

// ── 启动 WebSDK ───────────────────────────────────────
// Launch WebSDK
async function launchSDK(dir) {
  const token = tokens[dir];
  if (!token) { alert('请先获取 Token'); return; }

  const sdkCardId  = dir === 'out' ? 'o-sdk-card' : 'i-sdk-card';
  const containerId = dir === 'out' ? '#out-sdk' : '#in-sdk';
  const tlId        = dir === 'out' ? 'o-tl' : 'i-tl';

  g(sdkCardId).style.display = 'block';
  addEv(tlId, '▶️ 正在启动 WebSDK...', 'b');

  const refreshFn = dir === 'out' ? async () => { await initOut(); return tokens.out; }
                                  : async () => { await initIn();  return tokens.in;  };

  try {
    window.snsWebSdk
      .init(token, refreshFn)
      .withConf({ lang: 'zh' })
      .withOptions({ addViewportTag: false, adaptIframeHeight: true })
      .on('idCheck.onStepCompleted', p => {
        addEv(tlId, `✅ 步骤完成：${p?.idDocType || JSON.stringify(p)}`, 'g');
        logWebhook('SDK:onStepCompleted', p);
      })
      .on('idCheck.onApplicantStatusChanged', p => {
        const ans = p?.reviewAnswer;
        addEv(tlId, `🔄 状态变更：${p?.reviewStatus || ans || JSON.stringify(p)}`,
          ans === 'GREEN' ? 'g' : ans === 'RED' ? 'r' : 'y');
        logWebhook('SDK:onApplicantStatusChanged', p);
      })
      .on('idCheck.onApplicantSubmitted', p => {
        addEv(tlId, '📤 用户已提交信息', 'g');
        logWebhook('SDK:onApplicantSubmitted', p);
      })
      .on('idCheck.onError', e => {
        addEv(tlId, `❌ SDK 错误：${JSON.stringify(e)}`, 'r');
        logWebhook('SDK:Error', e);
      })
      .build()
      .launch(containerId);

    addEv(tlId, '🎉 WebSDK 已启动，等待用户操作', 'b');
  } catch(e) {
    addEv(tlId, `❌ WebSDK 启动失败：${e.message}`, 'r');
  }
}

// ── 查询 ─────────────────────────────────────────────
// Query
async function queryList() {
  const wallet = v('q-wallet'), dir = v('q-dir'),
        lim = v('q-lim')||10, off = v('q-off')||0;
  let path = `/api/tr/txns?limit=${lim}&offset=${off}&env=${currentEnv}${credQS()}`;
  if (dir)    path += `&direction=${dir}`;
  if (wallet) path += `&wallet=${encodeURIComponent(wallet)}`;
  try { show('q-list', await api(path)); }
  catch(e) { show('q-list', {error:e.message}, 'er'); }
}

async function queryDetail() {
  const tid = v('q-tid');
  if (!tid) { alert('请输入 txnId'); return; }
  try { show('q-detail', await api(`/api/tr/txns/${encodeURIComponent(tid)}?env=${currentEnv}${credQS()}`)); }
  catch(e) { show('q-detail', {error:e.message}, 'er'); }
}

async function queryStatus() {
  const tid = v('q-tid');
  if (!tid) { alert('请输入 txnId'); return; }
  try { show('q-detail', await api(`/api/tr/txns/${encodeURIComponent(tid)}/status?env=${currentEnv}${credQS()}`)); }
  catch(e) { show('q-detail', {error:e.message}, 'er'); }
}

// ── 取消 Travel Rule 交易 ─────────────────────────────
// Cancel a Travel Rule transaction
// 对应 Sumsub POST /resources/api/tr/{id}/cancel；适用于 TR 数据交换已完成但发送方决定
// 不再广播链上转账，或链上交易尚未广播的场景；若已成功广播上链，应改用补全 Hash 功能
// Maps to Sumsub POST /resources/api/tr/{id}/cancel; for when the TR data exchange is
// completed but the sender decides not to broadcast on-chain, or the on-chain transaction
// hasn't been broadcast yet; if already broadcast successfully, use the hash-completion feature instead
async function cancelTxn() {
  const tid = v('c-tid');
  if (!tid) { alert('请输入 Sumsub 交易 ID（kytTxnId）'); return; }
  if (!confirm(`确认取消交易 ${tid}？\n取消成功后状态变为 cancelled，视为流程关闭，且该操作不可撤销。`)) return;
  if (!confirmProd()) return;

  show('c-res', { status: '处理中...' }, 'info');
  try {
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/cancel?env=${currentEnv}${credQS()}`, 'POST');
    show('c-res', d, d.success ? 'ok' : 'er');
  } catch(e) { show('c-res', {error:e.message}, 'er'); }
}

// ── 补全区块链交易 Hash（paymentTxnId） ────────────────
// Supply the on-chain transaction hash (paymentTxnId)
// 对应 Sumsub PATCH /resources/kyt/txns/{id}/data/info，body: { paymentTxnId }；
// 用于把已上链的区块链交易 Hash 写入 Travel Rule 记录，使状态从 completed 异步推进为 finished
// Maps to Sumsub PATCH /resources/kyt/txns/{id}/data/info, body: { paymentTxnId };
// writes an already-broadcast on-chain transaction hash into the Travel Rule record, advancing
// its status from completed to finished asynchronously
async function patchTxnHash() {
  const tid = v('h-tid'), hash = v('h-hash');
  if (!tid)  { alert('请输入 Sumsub 交易 ID（kytTxnId）'); return; }
  if (!hash) { alert('请输入区块链交易 Hash（paymentTxnId）'); return; }
  if (!confirmProd()) return;

  show('h-res', { status: '处理中...' }, 'info');
  try {
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/hash`, 'PATCH', { paymentTxnId: hash, env: currentEnv, topBarCredentialId: currentCredentialId || undefined });
    show('h-res', d, d.success ? 'ok' : 'er');
  } catch(e) { show('h-res', {error:e.message}, 'er'); }
}

// ── Webhook log ───────────────────────────────────────
function logWebhook(type, data) {
  const log = g('wlog');
  if (log.children[0]?.style?.color) log.innerHTML = '';
  const t = new Date().toLocaleTimeString();
  const el = document.createElement('div');
  el.className = 'wle';
  el.innerHTML = `<span class="wt">[${t}]</span><span class="wk">${type}</span><pre style="margin-top:4px;color:#e2e8f0">${JSON.stringify(data,null,2)}</pre>`;
  log.insertBefore(el, log.firstChild);
}

function clearLog() { g('wlog').innerHTML = '<div style="color:#6b7280;font-size:13px">已清空</div>'; }

// ── 轮询服务端 webhook ────────────────────────────────
// Poll server-side webhook
let lastSeen = '';
async function pollHooks() {
  try {
    const d = await api('/api/tr/webhook/recent');
    if (d.success && d.data?.length) {
      const newest = d.data[0]?._receivedAt;
      if (newest && newest !== lastSeen) {
        d.data.filter(x => x._receivedAt > lastSeen)
              .forEach(x => logWebhook(x.type || 'webhook', x));
        lastSeen = newest;
      }
    }
  } catch {}
}

// ── 尝试从 ngrok 获取公网地址 ────────────────────────
// Attempt to obtain the public address from ngrok
// async function setWebhookUrl() {
//   try {
//     const d = await fetch('http://localhost:4040/api/tunnels').then(r=>r.json());
//     const url = d?.Tunnels?.[0]?.PublicUrl;
//     if (url) g('wh-url').textContent = url + '/api/tr/webhook';
//   } catch {
//     g('wh-url').textContent = '（先获取 ngrok URL 后填写）/api/tr/webhook';
//   }
// }

async function setWebhookUrl() {
  try {
    const d = await fetch('/api/ngrok-url').then(r => r.json());
    const base = (d.success && d.url) ? d.url : null;
    if (g('wh-url'))
      g('wh-url').textContent = base ? base + '/api/tr/webhook' : '（ngrok 未启动）/api/tr/webhook';
    if (g('fb-webhook-url')) {
      const fbUrl = base ? base + '/api/fireblocks/webhook' : '（ngrok 未启动）/api/fireblocks/webhook';
      g('fb-webhook-url').textContent = fbUrl;
      g('fb-webhook-url').dataset.url = fbUrl;
    }
  } catch {
    if (g('wh-url'))       g('wh-url').textContent       = '（获取失败）/api/tr/webhook';
    if (g('fb-webhook-url')) g('fb-webhook-url').textContent = '（获取失败）/api/fireblocks/webhook';
  }
}

function copyFbWebhookUrl() {
  const url = g('fb-webhook-url')?.dataset?.url || g('fb-webhook-url')?.textContent || '';
  if (!url || url.startsWith('（')) return;
  navigator.clipboard?.writeText(url).then(() => {
    const btn = g('fb-copy-btn');
    const orig = btn.textContent;
    btn.textContent = '✅ 已复制';
    setTimeout(() => { btn.textContent = orig; }, 2000);
  });
}

// ── Fireblocks Workspace 管理 ─────────────────────────
// Fireblocks workspace management
let _fbKnownWorkspaceIds = new Set();
// 缓存完整 workspace 列表（含 label 备注），供 Vault/白名单地址缓存、本公司客户管理、
// 交易对手地址簿等列表把 workspace_id 显示成备注名——这些列表本身的接口只返回原始 workspace_id
// 字符串，不会各自重复请求一次 workspace 列表，统一从这份缓存查
// Caches the full workspace list (including the label) — used by the Vault/whitelist address
// cache, Company Client Management, Counterparty Directory lists, etc. to display workspace_id as
// its label instead — those list endpoints only return the raw workspace_id string, none of them
// separately re-fetch the workspace list; they all look it up from this shared cache
let _fbWorkspaces = [];

/** workspace_id → 备注名（label），查不到就原样显示 ID；空/null 显示"(默认)" */
/** workspace_id -> label; falls back to the raw ID when not found; empty/null shows "(默认)" */
function fbWorkspaceLabel(workspaceId) {
  if (!workspaceId) return '(默认)';
  const ws = _fbWorkspaces.find(w => w.id === workspaceId);
  return ws ? (ws.label || ws.id) : workspaceId;
}

async function refreshFbWorkspaces() {
  // 顺序执行：告警过滤依赖 _fbKnownWorkspaceIds，必须等 workspace 列表先加载完
  // Sequential: alert filtering depends on _fbKnownWorkspaceIds, so the workspace list must load first
  await loadFbWorkspaceList();
  await loadFbWorkspaceAlerts();
}

async function loadFbWorkspaceList() {
  try {
    const d = await api('/api/fireblocks/workspaces');
    if (!d.success) return;
    _fbWorkspaces = d.data || [];
    _fbKnownWorkspaceIds = new Set((d.data || []).map(w => w.id));
    renderFbWorkspaceList(d.data || []);
    fillWorkspaceSelect('fb-manual-ws', d.data || [], '自动（按事件记录 / 默认凭证）');
    fillWorkspaceSelect('fbq-workspace', d.data || [], '全部');
    fillWorkspaceSelect('fb-vault-ws', d.data || [], '默认单 Workspace 凭证');
    fillWorkspaceSelect('fb-whitelist-ws', d.data || [], '默认单 Workspace 凭证');
    // "(default)" 合成条目在这里也被 fillWorkspaceSelect 排除——本公司客户的 fireblocksWorkspaceId
    // 要用来匹配出金 webhook payload 里的真实 workspaceId 字段（见
    // company-client-persistence-service.js 的 findClientByVaultOrAddress()），"(default)" 只是 UI
    // 展示用的合成标签，从不会出现在真实 webhook payload 里，选它会导致自动化永远匹配不上
    // The synthetic "(default)" entry is likewise excluded by fillWorkspaceSelect here — a company
    // client's fireblocksWorkspaceId is used to match the real workspaceId field in outbound webhook
    // payloads (see findClientByVaultOrAddress() in company-client-persistence-service.js);
    // "(default)" is only a UI-display label and never appears in a real webhook payload, so
    // selecting it would mean the automation could never match
    fillWorkspaceSelect('cc-ws', d.data || [], '— 请选择（先在「Fireblocks Webhook」页添加 Workspace）—');
    // "导入已有客户"的 Workspace 选择器，语义与上面 cc-ws 完全一致（同样要匹配真实 webhook
    // payload 里的 workspaceId，不含合成的 "(default)" 条目）
    // The "import existing client" Workspace picker, same semantics as cc-ws above (also needs to
    // match the real workspaceId in webhook payloads, excludes the synthetic "(default)" entry)
    fillWorkspaceSelect('ci-ws', d.data || [], '— 请选择（先在「Fireblocks Webhook」页添加 Workspace）—');
    // 对手方地址簿"录入对手方"卡片的 Workspace 选择器，同样语义：要匹配真实 webhook payload 里的
    // workspaceId，不含合成的 "(default)" 条目，留空即代表不指定
    // The counterparty directory "add counterparty" card's Workspace picker, same semantics: must
    // match the real workspaceId in webhook payloads, excludes the synthetic "(default)" entry,
    // blank means unspecified
    fillWorkspaceSelect('cpd-ws', d.data || [], '— 不指定 —');
    // 「TR记录」页三个 Workspace 筛选下拉（用于查询过滤，用"全部"而非"(default)"作为空值占位）
    // The "TR Records" page's three Workspace filter dropdowns (used for query filtering, "全部"
    // rather than "(default)" as the empty-value placeholder)
    fillWorkspaceSelect('trr-fb-workspace', d.data || [], '全部');
    fillWorkspaceSelect('trr-ae-workspace', d.data || [], '全部');
    fillWorkspaceSelect('trr-ic-workspace', d.data || [], '全部');
  } catch {}
}

// 填充一个 Workspace 下拉框，不含合成的 "(default)" 条目
// （手工卡片里留空即代表走默认凭证、查询卡片里留空即代表不按 workspace 过滤，
//  两者语义上都和 "(default)" 是同一件事，没必要重复一项）；保留之前的选中值。
// Fills a Workspace dropdown, excluding the synthetic "(default)" entry (in the manual card,
// leaving it blank already means "use default credentials"; in the query card, blank means "no
// workspace filter" — both are semantically the same as "(default)", no need to duplicate it);
// preserves the previously selected value.
function fillWorkspaceSelect(selectId, list, autoLabel) {
  const sel = g(selectId);
  if (!sel) return;
  const prev = sel.value;
  const real = list.filter(w => !w.isDefault);
  sel.innerHTML = `<option value="">${autoLabel}</option>`
    + real.map(w => `<option value="${w.id}">${w.label || w.id}（${w.id}）</option>`).join('');
  if (real.some(w => w.id === prev)) sel.value = prev;
}

function renderFbWorkspaceList(list) {
  const el = g('fb-ws-list');
  if (!list.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">尚未配置任何 workspace</div>';
    return;
  }
  el.innerHTML = `
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">Workspace ID</th><th style="padding:6px 4px">备注</th>
        <th style="padding:6px 4px">API Key</th><th style="padding:6px 4px">私钥文件（auth/）</th>
        <th style="padding:6px 4px">绑定的 Sumsub 凭证（自动化出/入金用）</th>
        <th style="padding:6px 4px"></th>
      </tr></thead>
      <tbody>
        ${list.map(w => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px"><code style="font-size:11px">${w.id}</code>${w.isDefault ? ' <span style="background:#e0e7ff;color:#3730a3;padding:1px 6px;border-radius:8px;font-size:10px">默认</span>' : ''}</td>
            <td style="padding:6px 4px">${w.label || '-'}</td>
            <td style="padding:6px 4px"><code style="font-size:11px">${w.apiKeyMasked || '-'}</code></td>
            <td style="padding:6px 4px">
              ${w.secretConfigured
                ? `<span style="color:#059669">✅</span> <code style="font-size:11px">${w.secretKeyFile || '-'}</code>`
                : `<span style="color:#991b1b">❌ 缺失</span> <code style="font-size:11px;color:#9ca3af">${w.secretKeyFile || '-'}</code>`}
            </td>
            <td style="padding:6px 4px">
              <select style="font-size:11px;padding:3px 6px" onchange="bindWorkspaceCredential('${w.id}', this.value)">
                <option value="">（未绑定，走系统默认凭证）</option>
                ${CREDENTIALS.map(c => `<option value="${c.id}" ${w.sumsubCredential?.credentialId === c.id ? 'selected' : ''}>${credentialLabel(c)}</option>`).join('')}
              </select>
            </td>
            <td style="padding:6px 4px;white-space:nowrap">
              <button class="btn g" style="font-size:11px;padding:3px 10px" onclick="testFbWorkspaceConnectivity('${w.id}', this)">🧪 测试连接</button>
              ${w.isDefault ? '' : `
                <button class="btn g" style="font-size:11px;padding:3px 10px" onclick="renameFbWorkspace('${w.id}', '${(w.label || '').replace(/'/g, "\\'")}')">✏️ 改备注</button>
                <button class="btn g" style="font-size:11px;padding:3px 10px" onclick="deleteFbWorkspace('${w.id}')">🗑️ 删除</button>
              `}
              <div style="margin-top:4px" id="fb-ws-testres-${cssId(w.id)}"></div>
            </td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}

// ── 操作日志 ─────────────────────────────────────────
// Audit log
async function loadAuditLog() {
  const el = g('al-list');
  el.innerHTML = '<div style="color:#6b7280;font-size:13px">加载中...</div>';
  try {
    const limit = v('al-limit') || 100;
    const path = v('al-path');
    const qs = `limit=${limit}` + (path ? `&path=${encodeURIComponent(path)}` : '');
    const d = await api(`/api/audit-log?${qs}`);
    if (!d.success) { el.innerHTML = `<div style="color:#991b1b;font-size:13px">${d.error}</div>`; return; }
    renderAuditLog(d.data || []);
  } catch (e) {
    el.innerHTML = `<div style="color:#991b1b;font-size:13px">${e.message}</div>`;
  }
}

const AUDIT_METHOD_COLOR = { POST: '#059669', PUT: '#d97706', PATCH: '#d97706', DELETE: '#991b1b' };

function renderAuditLog(list) {
  const el = g('al-list');
  if (!list.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">没有符合条件的记录</div>';
    return;
  }
  el.innerHTML = `
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">时间</th><th style="padding:6px 4px">操作人</th>
        <th style="padding:6px 4px">方法</th><th style="padding:6px 4px">路径</th>
        <th style="padding:6px 4px">状态码</th><th style="padding:6px 4px">耗时</th>
        <th style="padding:6px 4px">请求体</th>
      </tr></thead>
      <tbody>
        ${list.map(r => {
          const bodyStr = r.request_body ? JSON.stringify(r.request_body) : '';
          const bodyShort = bodyStr.length > 80 ? bodyStr.slice(0, 80) + '…' : bodyStr;
          const okColor = r.status_code && r.status_code < 400 ? '#059669' : '#991b1b';
          return `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px;color:#9ca3af;white-space:nowrap">${new Date(r.created_at).toLocaleString()}</td>
            <td style="padding:6px 4px">${r.username || '<span style="color:#9ca3af">未登录</span>'}</td>
            <td style="padding:6px 4px"><span style="color:${AUDIT_METHOD_COLOR[r.method] || '#6b7280'};font-weight:700">${r.method}</span></td>
            <td style="padding:6px 4px"><code style="font-size:11px">${r.path}</code></td>
            <td style="padding:6px 4px;color:${okColor}">${r.status_code ?? '-'}</td>
            <td style="padding:6px 4px;color:#9ca3af">${r.duration_ms != null ? r.duration_ms + 'ms' : '-'}</td>
            <td style="padding:6px 4px;color:#6b7280" title="${bodyStr.replace(/"/g, '&quot;')}"><code style="font-size:11px">${bodyShort || '-'}</code></td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>`;
}

/** workspace id 里的 '(' ')' 不是合法 CSS id 字符，转成安全的 DOM id 后缀 */
/** A workspace id's '(' ')' characters aren't valid in a CSS id — sanitized into a safe DOM id suffix */
function cssId(str) {
  return String(str).replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** 测试某 workspace 已保存的 API Key + 私钥是否有效，结果直接显示在该行下方 */
/** Tests whether a workspace's saved API Key + private key are valid; the result renders directly below that row */
async function testFbWorkspaceConnectivity(workspaceId, btn) {
  const resEl = g(`fb-ws-testres-${cssId(workspaceId)}`);
  if (btn) btn.disabled = true;
  if (resEl) resEl.innerHTML = '<span style="font-size:11px;color:#9ca3af">测试中...</span>';
  try {
    const d = await api(`/api/fireblocks/workspaces/${encodeURIComponent(workspaceId)}/test-connectivity`, 'POST');
    if (!d.success) {
      if (resEl) resEl.innerHTML = `<span style="font-size:11px;color:#991b1b">❌ ${d.error || '测试失败'}</span>`;
      return;
    }
    if (d.data.ok) {
      if (resEl) resEl.innerHTML = `<span style="font-size:11px;color:#059669">✅ 连接正常（Vault 账户可访问）</span>`;
    } else {
      const detail = typeof d.data.error === 'string' ? d.data.error : JSON.stringify(d.data.error);
      if (resEl) resEl.innerHTML = `<span style="font-size:11px;color:#991b1b">❌ 鉴权失败${d.data.status ? ` (${d.data.status})` : ''}：${detail}</span>`;
    }
  } catch (e) {
    if (resEl) resEl.innerHTML = `<span style="font-size:11px;color:#991b1b">❌ ${e.message}</span>`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// 默认/单 workspace 凭证（w.isDefault）不在这套动态多 workspace 机制里，不提供改备注/删除入口
// （对应后端 fireblocks-workspace-service.js 的 remove()/updateLabel() 也明确拒绝 id='(default)'）
// The default/single-workspace credentials (w.isDefault) aren't part of this dynamic
// multi-workspace mechanism — no rename/delete entry point is offered for them (the backend's
// remove()/updateLabel() in fireblocks-workspace-service.js explicitly reject id='(default)' too)
async function renameFbWorkspace(id, currentLabel) {
  const label = prompt('新的备注：', currentLabel || '');
  if (label === null || !label) return;
  try {
    const d = await api(`/api/fireblocks/workspaces/${encodeURIComponent(id)}`, 'PATCH', { label });
    if (!d.success) throw new Error(JSON.stringify(d.error));
    await loadFbWorkspaceList();
  } catch (e) { alert(`修改失败: ${e.message}`); }
}

// 删除只移除本地凭证（内存 + config/fireblocks-workspaces.json + 私钥文件），不清理已缓存的
// Vault/白名单地址、Sumsub 凭证绑定等引用了这个 workspaceId 的数据——那些引用不会报错，只是
// 该 workspace 的实时 API 调用会失效、退回既有兜底路径（详见后端 remove() 的注释）
// Deletion only removes the local credentials (in-memory + config/fireblocks-workspaces.json + the
// private key file) — it does not clean up cached Vault/whitelist addresses, Sumsub credential
// bindings, etc. that reference this workspaceId; those references won't error, that workspace's
// live API calls just stop working and fall back to the existing fallback paths (see the backend's
// remove() comment for details)
async function deleteFbWorkspace(id) {
  const ok = confirmTwice(
    `确认删除 workspace "${id}" 的凭证？`,
    `再次确认：会一并清理该 workspace 的 Vault/白名单地址缓存、绑定的 Sumsub 凭证关系；名下的本公司客户会被解绑（不删除客户本身，但会一并删除它们在这个 workspace 下的 Vault/Payment 绑定，需要之后重新绑定到新 workspace）。\n\n此操作不可撤销，真的要继续吗？`
  );
  if (!ok) return;
  try {
    const d = await api(`/api/fireblocks/workspaces/${encodeURIComponent(id)}`, 'DELETE');
    if (!d.success) throw new Error(JSON.stringify(d.error));
    const c = d.cleanup || {};
    const parts = [
      `Vault 地址缓存已清理 ${c.deletedVaultAddresses ?? 0} 条`,
      `白名单地址缓存已清理 ${c.deletedWhitelistAddresses ?? 0} 条`,
      (c.unboundClientIds || []).length ? `以下本公司客户已解绑、需要重新绑定 workspace：#${c.unboundClientIds.join(', #')}` : '没有本公司客户绑定在这个 workspace 下',
    ];
    if (d.warnings?.length) parts.push(`⚠️ 部分清理步骤失败：${d.warnings.join('；')}`);
    alert(parts.join('\n'));
    await loadFbWorkspaceList();
    await loadCompanyClients();
  } catch (e) { alert(`删除失败: ${e.message}`); }
}

// 只能从 GET /api/tr/credentials 已配置的凭证里选（下拉框选项来源即 CREDENTIALS，见 loadCredentials()）
// Can only pick from credentials already configured via GET /api/tr/credentials (the dropdown's
// options come from CREDENTIALS, populated by loadCredentials())
async function bindWorkspaceCredential(workspaceId, credentialId) {
  if (!credentialId) return; // 该 UI 暂不支持解绑，只支持切换绑定到另一条凭证 / this UI doesn't support unbinding yet, only rebinding to a different credential
  const d = await api(`/api/fireblocks/workspaces/${encodeURIComponent(workspaceId)}/sumsub-binding`, 'PUT', { credentialId });
  if (!d.success) { alert('绑定失败: ' + JSON.stringify(d.error)); await loadFbWorkspaceList(); return; }
  await loadFbWorkspaceList();
}

async function loadFbWorkspaceAlerts() {
  try {
    const d = await api('/api/fireblocks/workspaces/alerts');
    if (!d.success) return;
    renderFbWorkspaceAlerts(d.data || []);
  } catch {}
}

function renderFbWorkspaceAlerts(alerts) {
  const el = g('fb-ws-alert');
  // 已经补配过凭证的 workspaceId 不再提示
  // No longer prompt for workspaceIds that already have credentials configured
  const pending = alerts.filter(a => !_fbKnownWorkspaceIds.has(a.workspaceId));
  if (!pending.length) { el.innerHTML = ''; return; }

  const seen = new Set();
  const unique = pending.filter(a => (seen.has(a.workspaceId) ? false : seen.add(a.workspaceId)));

  el.innerHTML = `
    <div style="background:#fee2e2;border:1.5px solid #fecaca;border-radius:10px;padding:12px 14px;margin-bottom:14px">
      <div style="color:#991b1b;font-weight:700;font-size:13px;margin-bottom:8px">⚠️ 收到未配置凭证的 Workspace Webhook（冻结/解冻可能已静默失败）</div>
      ${unique.map(a => `
        <div style="display:flex;align-items:center;gap:8px;padding:4px 0;flex-wrap:wrap">
          <code style="font-size:11px;color:#7f1d1d">${a.workspaceId}</code>
          <span style="font-size:11px;color:#9ca3af">${a.eventType || ''} ${a.txnId ? '· txnId=' + a.txnId : ''} · ${new Date(a._receivedAt).toLocaleString()}</span>
          <button class="btn g" style="font-size:11px;padding:3px 10px" onclick="g('fb-ws-id').value=${JSON.stringify(a.workspaceId)};g('fb-ws-id').scrollIntoView({behavior:'smooth',block:'center'})">📋 用此 ID 添加</button>
        </div>`).join('')}
    </div>`;
}

async function addFbWorkspace() {
  const id     = v('fb-ws-id');
  const label  = v('fb-ws-label');
  const apiKey = v('fb-ws-apikey');
  const file   = g('fb-ws-secretfile').files[0];
  if (!id || !apiKey || !file) { alert('请填写 Workspace ID、API Key，并选择私钥文件'); return; }

  show('fb-ws-res', { status: '读取私钥文件中...' }, 'info');
  let secretKeyPem;
  try {
    secretKeyPem = await file.text();
  } catch (e) {
    show('fb-ws-res', { error: `私钥文件读取失败: ${e.message}` }, 'er');
    return;
  }

  try {
    const d = await api('/api/fireblocks/workspaces', 'POST', { id, label: label || undefined, apiKey, secretKeyPem });
    // vaultSync 是后端在添加 workspace 凭证成功后自动触发的一次 Vault 地址缓存同步（best-effort），
    // 与 workspace 添加结果一起展示，让操作者不必再手动去下方「Vault 地址缓存」卡片点一次同步
    // vaultSync is the Vault-address-cache sync the backend automatically triggers after
    // successfully adding a workspace credential (best-effort) — shown alongside the workspace-add
    // result so the operator doesn't need a separate manual sync click on the Vault address cache
    // card below
    show('fb-ws-res', d, d.success ? 'ok' : 'er');
    if (d.success) {
      g('fb-ws-id').value = ''; g('fb-ws-label').value = ''; g('fb-ws-apikey').value = ''; g('fb-ws-secretfile').value = '';
      await refreshFbWorkspaces();
      await loadFbVaultAddresses();
      // whitelistSync 同理是后端自动触发的白名单地址缓存同步（best-effort，见后端 POST
      // /api/fireblocks/workspaces 的注释）；同步成功的地址也会自动写入交易对手地址簿，一并刷新
      // 让操作者立即看到，不用再手动点两次刷新
      // whitelistSync is likewise the whitelist-address-cache sync the backend auto-triggers
      // (best-effort, see the comment on POST /api/fireblocks/workspaces on the backend); addresses
      // synced this way are also auto-written into the counterparty directory — refreshed here too
      // so the operator sees it immediately without two separate manual refresh clicks
      _fbWhitelistPage = 1;
      await loadFbWhitelistAddresses();
      await loadCounterpartyDirectory();
    }
  } catch (e) { show('fb-ws-res', { error: e.message }, 'er'); }
}

// ── Vault 地址缓存（钱包归属权判断依据） ─────────────────
// Vault address cache (basis for wallet-ownership determination)
async function syncFbVaultAddresses() {
  const workspaceId = v('fb-vault-ws');
  show('fb-vault-sync-res', { status: '同步中...' }, 'info');
  try {
    const d = await api('/api/fireblocks/vault-addresses/sync', 'POST', { workspaceId: workspaceId || undefined });
    show('fb-vault-sync-res', d, d.success ? 'ok' : 'er');
    if (d.success) { _fbVaultPage = 1; await loadFbVaultAddresses(); }
  } catch (e) { show('fb-vault-sync-res', { error: e.message }, 'er'); }
}

// 分页状态：每页固定 20 条(与后端 GET /api/fireblocks/vault-addresses 的默认 pageSize 一致)
// Pagination state: fixed at 20 per page (matches the backend GET
// /api/fireblocks/vault-addresses default pageSize)
let _fbVaultPage = 1;
const FB_VAULT_PAGE_SIZE = 20;

// Workspace 选择变化时（含"默认单 Workspace 凭证"选项）回到第一页并按新选择重新加载列表——
// 列表始终按当前选中的 Workspace 过滤展示，不再有"显示全部 Workspace"的状态
// When the Workspace selection changes (including the "default single-workspace credentials"
// option), resets to page 1 and reloads the list filtered by the new selection — the list is
// always filtered by whichever Workspace is currently selected, there's no "show every workspace"
// state anymore
function onFbVaultWsChange() {
  _fbVaultPage = 1;
  loadFbVaultAddresses();
}

async function loadFbVaultAddresses(page) {
  if (page) _fbVaultPage = page;
  // 空字符串（"默认单 Workspace 凭证"选项）转成 '__default__' 哨兵值，让后端按
  // workspace_id IS NULL 精确过滤，而不是被当作"未传 workspaceId"退化成不过滤、显示全部
  // Empty string (the "default single-workspace credentials" option) is converted to the
  // '__default__' sentinel, so the backend filters precisely by workspace_id IS NULL, instead of
  // being treated as "workspaceId omitted" and degrading into no filter at all (showing everything)
  const workspaceId = v('fb-vault-ws') || '__default__';
  try {
    const d = await api(`/api/fireblocks/vault-addresses?workspaceId=${encodeURIComponent(workspaceId)}&page=${_fbVaultPage}&pageSize=${FB_VAULT_PAGE_SIZE}`);
    if (!d.success) return;
    renderFbVaultAddresses(d.data || [], d.total || 0, d.page || _fbVaultPage);
  } catch {}
}

function renderFbVaultAddresses(list, total, page) {
  const el = g('fb-vault-list');
  if (!list.length) {
    el.innerHTML = `<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">${total ? '该页无数据' : '尚未缓存任何地址，请先同步'}</div>`;
    return;
  }
  const totalPages = Math.max(Math.ceil(total / FB_VAULT_PAGE_SIZE), 1);
  // 列宽固定比例与选择器一致（见 wrapCell()/ellipsisCell() 的对比说明），但这里内容超宽时整体
  // 换行显示，不使用省略号——本列表要求能直接看到完整地址/绑定客户等信息，不需要悬浮才能看全
  // Column width ratios match the picker (see the comment contrasting wrapCell()/ellipsisCell()),
  // but here overflowing content wraps onto multiple lines instead of being ellipsis-truncated —
  // this list needs the full address/bound-client etc. directly visible, without requiring a hover
  el.innerHTML = `
    <table style="width:100%;border-collapse:collapse;font-size:12px;table-layout:fixed">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px;width:24%">地址</th>
        <th style="padding:6px 4px;width:10%">资产</th>
        <th style="padding:6px 4px;width:10%">网络/链</th>
        <th style="padding:6px 4px;width:16%">Vault 账户</th>
        <th style="padding:6px 4px;width:14%">Workspace</th>
        <th style="padding:6px 4px;width:16%">绑定客户</th>
        <th style="padding:6px 4px;width:10%">同步时间</th>
      </tr></thead>
      <tbody>
        ${list.map(a => `
          <tr style="border-bottom:1px solid #f3f4f6">
            ${wrapCell(a.address, 'font-family:monospace')}
            ${wrapCell(a.asset_id || '-')}
            ${wrapCell(a.network || '-')}
            ${wrapCell(a.vault_account_name || a.vault_account_id || '-')}
            ${wrapCell(fbWorkspaceLabel(a.workspace_id))}
            ${a.bound_external_user_id
              ? wrapCell(`🔗 ${a.bound_external_user_id}`, 'color:#059669')
              : wrapCell('未绑定', 'color:#9ca3af')}
            ${wrapCell(new Date(a.synced_at).toLocaleString(), 'color:#9ca3af')}
          </tr>`).join('')}
      </tbody>
    </table>
    <div style="display:flex;align-items:center;justify-content:space-between;margin-top:8px">
      <span style="color:#9ca3af;font-size:11px">共 ${total} 个地址，第 ${page}/${totalPages} 页</span>
      <div style="display:flex;gap:6px">
        <button type="button" class="btn g" style="font-size:11px;padding:3px 10px" ${page <= 1 ? 'disabled' : ''} onclick="loadFbVaultAddresses(${page - 1})">‹ 上一页</button>
        <button type="button" class="btn g" style="font-size:11px;padding:3px 10px" ${page >= totalPages ? 'disabled' : ''} onclick="loadFbVaultAddresses(${page + 1})">下一页 ›</button>
      </div>
    </div>`;
}

// ── 白名单地址缓存（External/Internal Wallet 地址解析依据） ──────────
// Whitelist address cache (basis for resolving External/Internal Wallet addresses)
async function syncFbWhitelistAddresses() {
  const workspaceId = v('fb-whitelist-ws');
  show('fb-whitelist-sync-res', { status: '同步中...' }, 'info');
  try {
    const d = await api('/api/fireblocks/whitelist-addresses/sync', 'POST', { workspaceId: workspaceId || undefined });
    show('fb-whitelist-sync-res', d, d.success ? 'ok' : 'er');
    if (d.success) { _fbWhitelistPage = 1; await loadFbWhitelistAddresses(); }
  } catch (e) { show('fb-whitelist-sync-res', { error: e.message }, 'er'); }
}

// 分页状态：每页固定 10 条（与后端 GET /api/fireblocks/whitelist-addresses 的默认 pageSize
// 一致；比 Vault 地址缓存的 20 条更小，按需求单独指定）
// Pagination state: fixed at 10 per page (matches the default pageSize of GET
// /api/fireblocks/whitelist-addresses on the backend; smaller than the Vault address cache's 20,
// specifically called for by this feature's requirements)
let _fbWhitelistPage = 1;
const FB_WHITELIST_PAGE_SIZE = 10;

function onFbWhitelistWsChange() {
  _fbWhitelistPage = 1;
  loadFbWhitelistAddresses();
}

async function loadFbWhitelistAddresses(page) {
  if (page) _fbWhitelistPage = page;
  const workspaceId = v('fb-whitelist-ws') || '__default__';
  try {
    const d = await api(`/api/fireblocks/whitelist-addresses?workspaceId=${encodeURIComponent(workspaceId)}&page=${_fbWhitelistPage}&pageSize=${FB_WHITELIST_PAGE_SIZE}`);
    if (!d.success) return;
    renderFbWhitelistAddresses(d.data || [], d.total || 0, d.page || _fbWhitelistPage);
  } catch {}
}

function renderFbWhitelistAddresses(list, total, page) {
  const el = g('fb-whitelist-list');
  if (!list.length) {
    el.innerHTML = `<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">${total ? '该页无数据' : '尚未缓存任何白名单地址，请先同步'}</div>`;
    return;
  }
  const totalPages = Math.max(Math.ceil(total / FB_WHITELIST_PAGE_SIZE), 1);
  el.innerHTML = `
    <table style="width:100%;border-collapse:collapse;font-size:12px;table-layout:fixed">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px;width:24%">地址</th>
        <th style="padding:6px 4px;width:10%">资产</th>
        <th style="padding:6px 4px;width:10%">网络/链</th>
        <th style="padding:6px 4px;width:10%">类型</th>
        <th style="padding:6px 4px;width:16%">钱包名 / ID</th>
        <th style="padding:6px 4px;width:16%">Workspace</th>
        <th style="padding:6px 4px;width:14%">同步时间</th>
      </tr></thead>
      <tbody>
        ${list.map(a => `
          <tr style="border-bottom:1px solid #f3f4f6">
            ${wrapCell(a.address + (a.tag ? ` <span style="color:#9ca3af">tag:${a.tag}</span>` : ''), 'font-family:monospace')}
            ${wrapCell(a.asset_id || '-')}
            ${wrapCell(a.network || '-')}
            ${wrapCell(a.wallet_type === 'EXTERNAL_WALLET' ? 'External' : 'Internal')}
            ${wrapCell(a.wallet_name || a.wallet_id || '-')}
            ${wrapCell(fbWorkspaceLabel(a.workspace_id))}
            ${wrapCell(new Date(a.synced_at).toLocaleString(), 'color:#9ca3af')}
          </tr>`).join('')}
      </tbody>
    </table>
    <div style="display:flex;align-items:center;justify-content:space-between;margin-top:8px">
      <span style="color:#9ca3af;font-size:11px">共 ${total} 个地址，第 ${page}/${totalPages} 页</span>
      <div style="display:flex;gap:6px">
        <button type="button" class="btn g" style="font-size:11px;padding:3px 10px" ${page <= 1 ? 'disabled' : ''} onclick="loadFbWhitelistAddresses(${page - 1})">‹ 上一页</button>
        <button type="button" class="btn g" style="font-size:11px;padding:3px 10px" ${page >= totalPages ? 'disabled' : ''} onclick="loadFbWhitelistAddresses(${page + 1})">下一页 ›</button>
      </div>
    </div>`;
}

// ── 入金预检队列（对手方 VASP 主动发起的 Incoming Transfer Request） ─
// Inbound precheck queue (counterparty-VASP-initiated Incoming Transfer Request)
async function loadFbIncomingRequests() {
  try {
    const d = await api('/api/fireblocks/incoming-requests');
    if (!d.success) return;
    if (d.configured === false) {
      g('fb-incoming-list').innerHTML = '<div style="color:#92400e;background:#fef3c7;border-radius:8px;font-size:13px;padding:12px;text-align:center">⚠️ 数据库未配置，无法查询预检队列</div>';
      return;
    }
    renderFbIncomingRequests(d.data || []);
  } catch {}
}

function renderFbIncomingRequests(rows) {
  const el = g('fb-incoming-list');
  if (!rows.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">暂无对手方发起的预检请求</div>';
    return;
  }
  const ownershipBadge = (s) => ({
    confirmed     : '<span style="color:#059669">✅ 已确认</span>',
    unconfirmed   : '<span style="color:#991b1b">❌ 已拒绝</span>',
    pending_manual: '<span style="color:#92400e;font-weight:600">⏳ 待人工复核</span>',
  }[s] || s);
  const trBadge = (s) => ({
    approved: '<span style="color:#059669">✅ approved</span>',
    rejected: '<span style="color:#991b1b">❌ rejected</span>',
    on_hold : '<span style="color:#92400e">⏸️ on_hold</span>',
    created : '<span style="color:#6b7280">created</span>',
  }[s] || s);

  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px;white-space:nowrap">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 8px">kytTxnId</th><th style="padding:6px 8px">我方钱包</th><th style="padding:6px 8px">对方钱包</th>
        <th style="padding:6px 8px">needMasking</th><th style="padding:6px 8px">归属权</th><th style="padding:6px 8px">TR 状态</th>
        <th style="padding:6px 8px">已匹配入金</th><th style="padding:6px 8px">操作</th>
      </tr></thead>
      <tbody>
        ${rows.map(r => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 8px"><code style="font-size:11px">${r.kyt_txn_id}</code></td>
            <td style="padding:6px 8px"><code style="font-size:11px">${r.destination_wallet || '-'}</code></td>
            <td style="padding:6px 8px"><code style="font-size:11px">${r.origin_wallet || '-'}</code></td>
            <td style="padding:6px 8px">${r.need_masking ? '是' : '否'}</td>
            <td style="padding:6px 8px">${ownershipBadge(r.ownership_status)}</td>
            <td style="padding:6px 8px">${trBadge(r.tr_status)}</td>
            <td style="padding:6px 8px">${r.matched_fb_txn_id ? `<code style="font-size:11px">${r.matched_fb_txn_id}</code>` : '-'}</td>
            <td style="padding:6px 8px">
              ${r.ownership_status === 'pending_manual'
                ? `<button class="btn s" style="font-size:11px;padding:3px 10px" onclick="confirmIncomingOwnership(${JSON.stringify(r.kyt_txn_id)}, true)">✅ 确认归属</button>
                   <button class="btn g" style="font-size:11px;padding:3px 10px" onclick="confirmIncomingOwnership(${JSON.stringify(r.kyt_txn_id)}, false)">❌ 拒绝归属</button>`
                : '-'}
            </td>
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    <div style="color:#9ca3af;font-size:11px;margin-top:8px">共 ${rows.length} 条</div>`;
}

async function confirmIncomingOwnership(kytTxnId, confirmed) {
  const action = confirmed ? '确认' : '拒绝';
  if (!confirm(`${action}钱包归属权？\nkytTxnId: ${kytTxnId}`)) return;
  const workspaceId = prompt('该钱包属于哪个 Workspace？（可选，留空则不关联）', '') || undefined;
  try {
    const d = await api(`/api/fireblocks/incoming-requests/${encodeURIComponent(kytTxnId)}/ownership`, 'POST', { confirmed, workspaceId, env: currentEnv });
    if (d.success) {
      alert(`✅ 已${action}归属权`);
      await loadFbIncomingRequests();
    } else {
      alert(`❌ 操作失败：${JSON.stringify(d.error)}`);
    }
  } catch (e) { alert(`❌ 请求失败：${e.message}`); }
}

// ── 手工查询 / 冻结 / 解冻（按 Fireblocks 交易 ID） ───────
// Manual query / freeze / unfreeze (by Fireblocks transaction ID)
// fb-manual-txid 改为下拉框（此前是自由文本输入）——只列出方向为入金、且当前冻结状态为已冻结的
// Fireblocks 交易（走 GET /api/fireblocks/transactions?direction=in&frozen=true），这正是这张卡片
// 说明文字里"TR 被拒绝后保持冻结、需要人工复核"这类场景实际会用到的交易范围；出金交易/未冻结的
// 入金交易不会出现在这个下拉框里（Fireblocks 冻结 API 本来就只支持入金交易，出金调用会 400，
// 见 docs/PRD.md 的 F-04 说明）。
// fb-manual-txid changed to a dropdown (previously free-text) — lists only Fireblocks transactions
// that are inbound and currently frozen (via GET /api/fireblocks/transactions?direction=in&frozen=true),
// exactly the scope this card's own description text describes actually using ("TR rejected, stays
// frozen, needs manual review"); outbound transactions / non-frozen inbound transactions never appear
// in this dropdown (the Fireblocks freeze API only supports inbound transactions in the first place —
// calling it on an outbound one 400s, see the F-04 note in docs/PRD.md).
async function loadFbManualTxIdOptions() {
  const sel = g('fb-manual-txid');
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = '<option value="">加载中...</option>';
  try {
    const d = await api('/api/fireblocks/transactions?direction=in&frozen=true&limit=200');
    const rows = d.success ? (d.data || []) : [];
    if (!rows.length) {
      sel.innerHTML = '<option value="">— 当前没有已冻结的入金交易 —</option>';
      return;
    }
    sel.innerHTML = '<option value="">— 请选择 —</option>'
      + rows.map(r => `<option value="${r.txn_id}">${r.txn_id}（${r.amount ?? '-'} ${r.currency_code || ''}, ${fbWorkspaceLabel(r.workspace_id)}）</option>`).join('');
    if (rows.some(r => r.txn_id === prev)) sel.value = prev;
  } catch {
    sel.innerHTML = '<option value="">加载失败，点 🔄 重试</option>';
  }
}

/** 由事件列表等其它入口设置 txId 时使用——若该 txId 不在当前下拉框选项里（比如是刚发生、
 *  尚未刷新进列表的事件，或该笔交易根本不是"入金+已冻结"，如出金交易的手工查询场景），
 *  临时插入一个选项再选中，而不是像原生 select 那样静默选不中、值不生效。 */
/** Used when other entry points (e.g. the event list) set txId — if that txId isn't already among
 *  the dropdown's current options (e.g. a just-happened event not yet refreshed into the list, or a
 *  transaction that isn't "inbound + frozen" at all, such as manually querying an outbound
 *  transaction), temporarily inserts an option and selects it, rather than silently failing to
 *  select anything the way a plain <select> would. */
function setFbManualTxId(txnId) {
  const sel = g('fb-manual-txid');
  if (!sel || !txnId) return;
  if (![...sel.options].some(o => o.value === txnId)) {
    sel.insertAdjacentHTML('beforeend', `<option value="${txnId}">${txnId}（来自事件列表）</option>`);
  }
  sel.value = txnId;
}

async function fbManualQuery() {
  const txId = v('fb-manual-txid');
  const workspaceId = v('fb-manual-ws');
  if (!txId) { alert('请选择 Fireblocks 交易 ID'); return; }
  try {
    const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
    const d = await api(`/api/fireblocks/transaction/${encodeURIComponent(txId)}${qs}`);
    show('fb-manual-res', d, d.success ? 'ok' : 'er');
  } catch (e) { show('fb-manual-res', { error: e.message }, 'er'); }
}

async function fbManualFreeze() {
  const txId = v('fb-manual-txid');
  const workspaceId = v('fb-manual-ws');
  if (!txId) { alert('请选择 Fireblocks 交易 ID'); return; }
  if (!confirm(`确认冻结交易 ${txId}${workspaceId ? `（workspace: ${workspaceId}）` : ''} ？`)) return;
  try {
    const d = await api('/api/fireblocks/freeze', 'POST', { fbTxnId: txId, workspaceId: workspaceId || undefined });
    show('fb-manual-res', d, d.success ? 'ok' : 'er');
    if (d.success) { pollFbWebhooks(); loadFbManualTxIdOptions(); }
  } catch (e) { show('fb-manual-res', { error: e.message }, 'er'); }
}

async function fbManualUnfreeze() {
  const txId = v('fb-manual-txid');
  const workspaceId = v('fb-manual-ws');
  if (!txId) { alert('请选择 Fireblocks 交易 ID'); return; }
  if (!confirm(`确认解冻交易 ${txId}${workspaceId ? `（workspace: ${workspaceId}）` : ''} ？`)) return;
  try {
    const d = await api('/api/fireblocks/unfreeze', 'POST', { fbTxnId: txId, workspaceId: workspaceId || undefined });
    show('fb-manual-res', d, d.success ? 'ok' : 'er');
    if (d.success) { pollFbWebhooks(); loadFbManualTxIdOptions(); }
  } catch (e) { show('fb-manual-res', { error: e.message }, 'er'); }
}

// ── Fireblocks Webhook 事件 ───────────────────────────
// Fireblocks webhook events
let _fbEvents = [];
let fbLastSeen = '';

async function pollFbWebhooks() {
  try {
    const d = await api('/api/fireblocks/webhook/recent');
    if (!d.success) return;
    g('fb-poll-status').textContent = `已刷新 ${new Date().toLocaleTimeString()}`;
    const newest = d.data?.[0]?._receivedAt || '';
    if (newest !== fbLastSeen || _fbEvents.length !== (d.data?.length || 0)) {
      fbLastSeen = newest;
      _fbEvents  = d.data || [];
      renderFbEvents(_fbEvents);
    }
    loadFbWorkspaceAlerts();
  } catch {}
}

// 入金 Travel Rule 交易的 travelRuleInfo.status 子状态——纯展示，"能不能入账"在这套系统里
// 就是"能不能解冻"，而解冻与否已经由 handleTrStatusChange() 按对应的 webhook 类型
// （approved/rejected/onHold/awaitingUser）自动正确处理了，这里不提供任何"冻结/解冻"按钮，
// 只是让运营一眼看到具体是哪种子状态、文档建议的后续业务动作是什么（如"退回资金，通知用户"，
// 这是业务操作，不是 Fireblocks 冻结/解冻本身）。
// The travelRuleInfo.status sub-status for an inbound Travel Rule transaction — purely
// informational. "Creditable" in this system means "unfreezable", and that decision is already
// handled correctly by handleTrStatusChange() based on the corresponding webhook type
// (approved/rejected/onHold/awaitingUser) — no freeze/unfreeze button is offered here, this just
// lets staff see at a glance which sub-status occurred and the doc's recommended follow-up business
// action (e.g. "return the funds, notify the user" — a business action, not the Fireblocks
// freeze/unfreeze call itself).
const _trStatusBadge = (status) => {
  const map = {
    completed:                      { icon: '✅', label: '可以入账', note: '正常处理' },
    counterpartyMismatchedData:     { icon: '❌', label: '不可入账·数据不匹配', note: '调查差异，联系对手方或用户' },
    counterpartyVaspNotFound:       { icon: '❌', label: '不可入账·未找到对手方VASP', note: '退回资金，通知用户' },
    counterpartyVaspNotReachable:   { icon: '❌', label: '不可入账·对手方VASP不可达', note: '按回退流程处理' },
    awaitingCounterparty:           { icon: '⏳', label: '暂缓入账', note: '等待对手方响应' },
    counterpartyVaspGeneralDecline: { icon: '❌', label: '不可入账·对手方拒绝', note: '按合规流程处理' },
  };
  const m = map[status];
  if (!m) return '';
  const color = m.icon === '✅' ? '#059669' : m.icon === '⏳' ? '#92400e' : '#991b1b';
  return `<span style="color:${color};font-size:11px" title="${m.note}">${m.icon} ${m.label}</span>`;
};

function renderFbEvents(events) {
  const el = g('fb-events');
  if (!events.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:20px;text-align:center">尚无事件，请触发交易或点击刷新...</div>';
    return;
  }
  el.innerHTML = events.map((ev, i) => {
    const ti    = ev.txnInfo || {};
    const isOut = ti.direction !== 'in';

    const dirBadge = isOut
      ? '<span style="background:#fef3c7;color:#92400e;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">🔼 出金</span>'
      : '<span style="background:#d1fae5;color:#065f46;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">🔽 入金</span>';

    const actionBadge = (() => {
      if (ev.action === 'direct_submit')        return '<span style="background:#dcfce7;color:#166534;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">✅ 分支1 直接提交</span>';
      if (ev.action === 'websdk_created')       return '<span style="background:#fef3c7;color:#92400e;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">📩 分支2 WebSDK</span>';
      if (ev.action === 'internal_transfer_no_tr') return '<span style="background:#e0e7ff;color:#3730a3;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600" title="双方 Vault 属于同一个本公司客户，判定为内部资金调度，未提交 Travel Rule、未冻结">🔁 同客户内部转账（跳过TR）</span>';
      if (ev.action === 'inbound_tr' || ev.action === 'inbound_notification') {
        const s = ev.trStatus;
        if (s === 'existing')            return '<span style="background:#e0e7ff;color:#3730a3;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">📬 入金(已有TR)</span>';
        if (s === 'error')               return '<span style="background:#fee2e2;color:#991b1b;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">⚠️ 入金TR失败</span>';
        if (s === 'skipped_no_wallets')  return '<span style="background:#fef3c7;color:#92400e;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">⚠️ 入金(缺地址)</span>';
        if (s)                           return '<span style="background:#d1fae5;color:#065f46;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">📥 入金TR已提交</span>';
        return '<span style="background:#e0e7ff;color:#3730a3;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">📬 入金通知</span>';
      }
      return `<span style="background:#f3f4f6;color:#374151;padding:2px 8px;border-radius:10px;font-size:11px">${ev.action}</span>`;
    })();

    const freezeBadge = (() => {
      if (ev.trRejected)   return '<span style="background:#fef3c7;color:#92400e;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">⛔ TR拒绝(冻结中)</span>';
      if (ev.unfrozenAt)   return '<span style="background:#d1fae5;color:#065f46;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">🔓 已解冻</span>';
      if (ev.frozen)       return '<span style="background:#fee2e2;color:#991b1b;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600">🔒 已冻结</span>';
      return '';
    })();

    const srcBadge = ev.source === 'real'
      ? '<span style="background:#fce7f3;color:#9d174d;padding:2px 6px;border-radius:6px;font-size:10px;font-weight:600">真实</span>'
      : '<span style="background:#f3f4f6;color:#6b7280;padding:2px 6px;border-radius:6px;font-size:10px">模拟</span>';

    const emailStatus = ev.emailSent
      ? `<span style="color:#059669;font-size:12px">✅ 邮件已发至 ${ev.emailTo || '-'}</span>`
      : `<span style="color:#9ca3af;font-size:12px">📭 未发送${ev.emailTo ? '' : '（无邮箱配置）'}</span>`;

    const loadBtn = isOut
      ? `<button class="btn p" style="font-size:12px;padding:5px 12px" onclick="loadFbEventToForm(${i},'out')">📋 加载到出金表单</button>`
      : `<button class="btn s" style="font-size:12px;padding:5px 12px" onclick="loadFbEventToForm(${i},'in')">📋 加载到入金表单</button>`;

    // 把该事件记录的 workspaceId 一并回填到手工操作卡片的下拉框（若该 workspace 尚未配置，select 里没有匹配项，回填会静默失败，不影响操作——后端仍会按事件记录自动解析）
    // Also back-fill the event's workspaceId into the manual-ops card's dropdown (if that workspace
    // isn't configured yet, there's no matching option and the assignment silently no-ops — doesn't
    // block the action, since the backend still auto-resolves it from the event record)
    const wsPrefill = `g('fb-manual-ws').value=${JSON.stringify(ev.workspaceId || '')};`;
    // fb-manual-txid 现在是下拉框，只预置"入金+已冻结"的选项——这里用 setFbManualTxId() 而不是
    // 直接赋值 .value，因为这个快捷按钮对任意事件（出金/未冻结的入金）都会出现，直接赋值在下拉框
    // 没有对应选项时会静默选不中（原生 select 行为），setFbManualTxId() 会在缺失时先插入一个临时选项
    // fb-manual-txid is now a dropdown pre-populated with only "inbound + frozen" options — using
    // setFbManualTxId() here instead of a direct .value assignment, because this quick button appears
    // next to every event (including outbound / non-frozen inbound ones); a direct assignment would
    // silently fail to select anything when there's no matching option (native <select> behavior),
    // whereas setFbManualTxId() inserts a temporary option first when missing
    const freezeBtn = ti.txnId
      ? `<button class="btn g" style="font-size:12px;padding:5px 12px" onclick="setFbManualTxId(${JSON.stringify(ti.txnId)});${wsPrefill}fbManualFreeze()">🔒 冻结</button>
         <button class="btn g" style="font-size:12px;padding:5px 12px" onclick="setFbManualTxId(${JSON.stringify(ti.txnId)});${wsPrefill}fbManualUnfreeze()">🔓 解冻</button>`
      : '';

    return `
    <div style="border:1.5px solid #e5e7eb;border-radius:10px;padding:14px 16px;margin-bottom:10px;background:#fafbff">
      <div style="display:flex;align-items:center;gap:7px;margin-bottom:10px;flex-wrap:wrap">
        ${dirBadge} ${actionBadge} ${freezeBadge} ${srcBadge}
        <span style="font-size:11px;color:#9ca3af;margin-left:auto">${new Date(ev._receivedAt).toLocaleString()}</span>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;font-size:12px;margin-bottom:10px">
        <div><span style="color:#6b7280">txnId:</span> <code style="font-size:11px">${ti.txnId || '-'}</code></div>
        <div><span style="color:#6b7280">金额:</span> <strong>${ti.amount} ${ti.currencyCode}</strong></div>
        <div style="grid-column:1/-1"><span style="color:#6b7280">发送方:</span> <code style="font-size:11px;word-break:break-all">${ti.fromWallet || '-'}</code></div>
        <div style="grid-column:1/-1"><span style="color:#6b7280">接收方:</span> <code style="font-size:11px;word-break:break-all">${ti.toWallet || '-'}</code></div>
        ${ev.trTxnId ? `<div style="grid-column:1/-1"><span style="color:#6b7280">Sumsub TR ID:</span> <code style="font-size:11px;color:#4f46e5">${ev.trTxnId}</code><span style="margin-left:6px;font-size:10px;color:#6b7280">(${ev.trStatus || ''})</span></div>` : ''}
        ${ev.frozenAt    ? `<div><span style="color:#991b1b;font-size:11px">🔒 冻结时间:</span> <code style="font-size:11px">${new Date(ev.frozenAt).toLocaleTimeString()}</code></div>` : ''}
        ${ev.unfrozenAt  ? `<div><span style="color:#059669;font-size:11px">🔓 解冻时间:</span> <code style="font-size:11px">${new Date(ev.unfrozenAt).toLocaleTimeString()}</code></div>` : ''}
        ${ev.trRejectedAt ? `<div style="grid-column:1/-1"><span style="color:#92400e;font-size:11px">⛔ TR拒绝时间:</span> <code style="font-size:11px">${new Date(ev.trRejectedAt).toLocaleTimeString()}</code><span style="margin-left:6px;color:#9ca3af;font-size:10px">交易保持冻结，请人工处理</span></div>` : ''}
        ${ev.travelRuleStatus ? `<div style="grid-column:1/-1"><span style="color:#6b7280;font-size:11px">Travel Rule 结果:</span> ${_trStatusBadge(ev.travelRuleStatus)}</div>` : ''}
      </div>
      <div style="display:flex;align-items:center;gap:10px;padding-top:8px;border-top:1px solid #f0f0f0;flex-wrap:wrap">
        <div style="flex:1;min-width:180px">📧 ${emailStatus}</div>
        ${loadBtn}
        ${freezeBtn}
        <button class="btn w" style="font-size:12px;padding:5px 12px" onclick="promptResendEmail(${i})">📧 发/重发邮件</button>
      </div>
    </div>`;
  }).join('');
}

function loadFbEventToForm(idx, dir) {
  const ev = _fbEvents[idx];
  if (!ev) return;
  const ti = ev.txnInfo || {};

  if (dir === 'in') {
    tab('in', document.querySelector('nav button[data-tab="in"]'));
    if (ti.txnId)  g('i-btid').value = ti.txnId;
    if (ti.userId) g('i-uid').value  = ti.userId;
    addEv('i-tl', `📋 已从 FB 事件加载（入金），请填写 beneficiaryTxnId 后获取 Token`, 'b');
  } else {
    tab('out', document.querySelector('nav button[data-tab="out"]'));
    const map = { 'o-uid': ti.userId, 'o-from': ti.fromWallet, 'o-to': ti.toWallet, 'o-amt': ti.amount, 'o-cur': ti.currencyCode, 'o-txnid': ti.txnId, 'o-email': ti.userEmail, 'o-name': ti.userName };
    for (const [id, val] of Object.entries(map)) { if (val != null) g(id).value = val; }
    addEv('o-tl', `📋 已从 FB 事件加载 (txnId: ${ti.txnId || '?'})，可修改邮箱后获取 Token`, 'b');
  }
}

function promptResendEmail(idx) {
  const ev = _fbEvents[idx];
  if (!ev) return;
  const def = ev.emailTo || ev.txnInfo?.userEmail || '';
  const email = prompt('输入目标邮箱地址（留空则使用服务器配置的默认邮箱）：', def);
  if (email === null) return;
  resendFbEmail(idx, email.trim());
}

async function resendFbEmail(idx, email) {
  try {
    const d = await api('/api/fireblocks/resend-email', 'POST', { index: idx, email: email || undefined });
    if (d.success) {
      alert(`✅ 邮件已发送至：${d.emailTo}`);
      pollFbWebhooks();
    } else {
      alert(`❌ 发送失败：${JSON.stringify(d.error)}`);
    }
  } catch(e) { alert(`❌ 请求失败：${e.message}`); }
}

function clearFbLog() {
  _fbEvents  = [];
  fbLastSeen = '';
  g('fb-events').innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:20px;text-align:center">已清空，等待新事件...</div>';
}

// ── 交易记录查询（数据库持久化）───────────────────────
// Transaction record query (database-persisted)
async function queryFbTransactions() {
  const params = new URLSearchParams();
  const direction   = v('fbq-direction');
  const frozen      = v('fbq-frozen');
  const workspaceId = v('fbq-workspace');
  const env         = v('fbq-env');
  const q           = v('fbq-q');
  const limit       = v('fbq-limit');
  if (direction)   params.set('direction', direction);
  if (frozen)      params.set('frozen', frozen);
  if (workspaceId) params.set('workspaceId', workspaceId);
  if (env)         params.set('env', env);
  if (q)           params.set('q', q);
  if (limit)        params.set('limit', limit);

  g('fbq-results').innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">查询中...</div>';
  try {
    const d = await api(`/api/fireblocks/transactions?${params.toString()}`);
    if (!d.success) {
      g('fbq-results').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">查询失败：${d.error || '未知错误'}</div>`;
      return;
    }
    if (d.configured === false) {
      g('fbq-results').innerHTML = '<div style="color:#92400e;background:#fef3c7;border-radius:8px;font-size:13px;padding:12px;text-align:center">⚠️ 数据库未配置（DATABASE_URL），无法查询历史交易记录</div>';
      return;
    }
    renderFbTxnQueryResults(d.data || []);
  } catch (e) {
    g('fbq-results').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">查询失败：${e.message}</div>`;
  }
}

function renderFbTxnQueryResults(rows) {
  const el = g('fbq-results');
  if (!rows.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">没有匹配的记录</div>';
    return;
  }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px;white-space:nowrap">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 8px">方向</th><th style="padding:6px 8px">txnId</th><th style="padding:6px 8px">金额</th>
        <th style="padding:6px 8px">TR 状态</th><th style="padding:6px 8px">冻结</th><th style="padding:6px 8px">Travel Rule 结果</th>
        <th style="padding:6px 8px">Workspace</th><th style="padding:6px 8px">Env</th><th style="padding:6px 8px">时间</th>
      </tr></thead>
      <tbody>
        ${rows.map(r => {
          const dirBadge = r.direction === 'in'
            ? '<span style="background:#d1fae5;color:#065f46;padding:1px 6px;border-radius:8px;font-size:10px;font-weight:600">🔽入金</span>'
            : '<span style="background:#fef3c7;color:#92400e;padding:1px 6px;border-radius:8px;font-size:10px;font-weight:600">🔼出金</span>';
          const freezeBadge = r.on_hold_at
            ? '<span style="color:#92400e">⏸️待人工审核(冻结中)</span>'
            : r.tr_rejected_at
              ? '<span style="color:#92400e">⛔拒绝(冻结中)</span>'
              : r.frozen
                ? '<span style="color:#991b1b">🔒已冻结</span>'
                : r.unfrozen_at
                  ? '<span style="color:#059669">🔓已解冻</span>'
                  : '<span style="color:#9ca3af">-</span>';
          // compliance_flag：命中已登记但未通过的预检记录后资金仍到账（详见 fireblocks-transaction-service.js
          // 的入金预检匹配逻辑）——醒目标红整行，提示需要人工确认解冻还是放行
          // compliance_flag: funds arrived despite matching an already-registered but non-passing
          // precheck record (see the inbound precheck-match logic in fireblocks-transaction-service.js)
          // — highlight the entire row and prompt for a manual unfreeze/release decision
          const rowStyle = r.compliance_flag
            ? 'border-bottom:1px solid #f3f4f6;background:#fef2f2'
            : 'border-bottom:1px solid #f3f4f6';
          const complianceBadge = r.compliance_flag
            ? ' <span style="background:#991b1b;color:#fff;padding:1px 6px;border-radius:8px;font-size:10px;font-weight:600" title="命中预检记录但未通过，资金仍到账，需人工确认解冻还是放行">⚠️ 合规违规</span>'
            : '';
          return `
          <tr style="${rowStyle}">
            <td style="padding:6px 8px">${dirBadge}${complianceBadge}</td>
            <td style="padding:6px 8px"><code style="font-size:11px">${r.txn_id}</code></td>
            <td style="padding:6px 8px">${r.amount ?? '-'} ${r.currency_code || ''}</td>
            <td style="padding:6px 8px">${r.tr_status || '-'}</td>
            <td style="padding:6px 8px">${freezeBadge}</td>
            <td style="padding:6px 8px">${_trStatusBadge(r.travel_rule_status) || '-'}</td>
            <td style="padding:6px 8px"><code style="font-size:10px">${r.workspace_id || '-'}</code></td>
            <td style="padding:6px 8px">${r.env || '-'}</td>
            <td style="padding:6px 8px;color:#9ca3af">${new Date(r.created_at).toLocaleString()}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
    </div>
    <div style="color:#9ca3af;font-size:11px;margin-top:8px">共 ${rows.length} 条</div>`;
}

async function sendMockTxn(dir = 'out') {
  if (!confirmProd()) return;
  const isOut  = dir === 'out';
  const resId  = isOut ? 'fb-res-out' : 'fb-res-in';
  const endpt  = isOut ? '/api/fireblocks/test/outbound' : '/api/fireblocks/test/inbound';

  const body = {
    fromWallet: v(isOut ? 'fb-from'  : 'fbi-from') || undefined,
    toWallet  : v(isOut ? 'fb-to'    : 'fbi-to')   || undefined,
    amount    : v(isOut ? 'fb-amt'   : 'fbi-amt')   || (isOut ? '1.0' : '5.0'),
    asset     : v(isOut ? 'fb-asset' : 'fbi-asset') || 'ETH',
    email     : v(isOut ? 'fb-email' : 'fbi-email') || undefined,
    name      : v(isOut ? 'fb-name'  : 'fbi-name')  || undefined,
    env       : currentEnv,
  };

  show(resId, { status: '处理中...' }, 'info');
  try {
    const d = await api(endpt, 'POST', body);
    show(resId, d, d.success ? 'ok' : 'er');
    if (d.success) {
      if (d.redirectUrl) {
        g(resId).innerHTML += `<div style="margin-top:8px">🌐 <a href="${d.redirectUrl}" target="_blank" style="color:#4f6ef7;font-weight:600">在出金表单中预览 →</a></div>`;
      }
      await pollFbWebhooks();
    }
  } catch(e) { show(resId, { error: e.message }, 'er'); }
}

// ── URL 参数读取（从 test/outbound 跳转或邮件链接）──────
// URL parameter reading (from test/outbound navigation or email links)
function readUrlParams() {
  const sp  = new URLSearchParams(location.search);
  const dir = sp.get('direction') || 'out';
  const tok = sp.get('token');

  if (dir === 'in') {
    tab('in', document.querySelector('nav button[data-tab="in"]'));
    if (tok) {
      tokens.in = tok;
      g('btn-in').disabled = false;
      addEv('i-tl', '🔗 从邮件链接打开，Token 已就绪，可直接启动 WebSDK', 'g');
    }
    return;
  }

  // direction === 'out'（默认）
  // direction === 'out' (default)
  const fieldMap = {
    userId    : 'o-uid',
    fromWallet: 'o-from',
    toWallet  : 'o-to',
    amount    : 'o-amt',
    currency  : 'o-cur',
    txnId     : 'o-txnid',
    email     : 'o-email',
    name      : 'o-name',
  };
  let filled = false;
  for (const [param, inputId] of Object.entries(fieldMap)) {
    const val = sp.get(param);
    if (val) { g(inputId).value = val; filled = true; }
  }
  if (filled) addEv('o-tl', '📋 已从交易参数自动填写表单', 'b');
  if (tok) {
    tokens.out = tok;
    g('btn-out').disabled = false;
    addEv('o-tl', '🔗 从邮件链接打开，Token 已就绪，可直接启动 WebSDK', 'g');
  }
}

// ── 入金检查（After Deposit，无 beneficiaryTxnId 时使用） ────
// Inbound check (After Deposit, used when no beneficiaryTxnId was provided)
async function queryInboundCheck() {
  const params = new URLSearchParams();
  const paymentTxnId     = v('ic-paytx');
  const beneficiaryWallet = v('ic-benewallet');
  const counterpartyWallet = v('ic-cpwallet');
  const currencyCode      = v('ic-currency');
  const cryptoChain        = v('ic-chain');
  const amountMin          = v('ic-amtmin');
  const amountMax          = v('ic-amtmax');
  const txnDateFrom        = v('ic-datefrom');
  const txnDateTo          = v('ic-dateto');

  if (paymentTxnId)      params.set('paymentTxnId', paymentTxnId);
  if (beneficiaryWallet) params.set('beneficiaryWallet', beneficiaryWallet);
  if (counterpartyWallet) params.set('counterpartyWallet', counterpartyWallet);
  if (currencyCode)      params.set('currencyCode', currencyCode);
  if (cryptoChain)       params.set('cryptoChain', cryptoChain);
  if (amountMin)         params.set('amountMin', amountMin);
  if (amountMax)         params.set('amountMax', amountMax);
  if (txnDateFrom)       params.set('txnDateFrom', txnDateFrom);
  if (txnDateTo)         params.set('txnDateTo', txnDateTo);
  params.set('env', currentEnv);
  if (currentCredentialId) params.set('topBarCredentialId', currentCredentialId);

  show('ic-query-res', { status: '查询中...' }, 'info');
  try {
    const d = await api(`/api/tr/txns/query-inbound?${params.toString()}`);
    show('ic-query-res', d, d.success ? 'ok' : 'er');
    if (d.success) renderInboundCheckResults(d.data?.items || []);
  } catch (e) { show('ic-query-res', { error: e.message }, 'er'); }
}

function renderInboundCheckResults(items) {
  const el = g('ic-query-list');
  if (!items.length) {
    el.innerHTML = '<div style="color:#92400e;background:#fef3c7;border-radius:8px;font-size:13px;padding:12px;text-align:center">⚠️ 未找到匹配记录，可在下方 Step B 手动创建</div>';
    return;
  }
  el.innerHTML = `
    <div style="color:#059669;background:#d1fae5;border-radius:8px;font-size:13px;padding:10px 12px;margin-bottom:8px">✅ 找到 ${items.length} 条候选记录，请核对后再决定是否仍需创建</div>
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">Sumsub ID</th><th style="padding:6px 4px">状态</th>
        <th style="padding:6px 4px">金额</th><th style="padding:6px 4px">paymentTxnId</th><th style="padding:6px 4px">交易时间</th>
      </tr></thead>
      <tbody>
        ${items.map(t => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px"><code style="font-size:11px">${t.id || '-'}</code></td>
            <td style="padding:6px 4px">${t.review?.reviewStatus || t.status || '-'}</td>
            <td style="padding:6px 4px">${t.data?.info?.amount ?? '-'} ${t.data?.info?.currencyCode || ''}</td>
            <td style="padding:6px 4px"><code style="font-size:11px">${t.data?.info?.paymentTxnId || '-'}</code></td>
            <td style="padding:6px 4px;color:#9ca3af">${t.data?.txnDate || t.createdAt || '-'}</td>
          </tr>`).join('')}
      </tbody>
    </table>
    </div>`;
}

async function createInboundCheck() {
  const body = {
    userId: v('ic-uid'),
    userName: v('ic-uname') || undefined,
    toWallet: v('ic-towallet'),
    fromWallet: v('ic-fromwallet'),
    amount: v('ic-amount'),
    currencyCode: v('ic-cur'),
    cryptoChain: v('ic-c-chain') || undefined,
    // 必填：Sumsub 官方文档规定 info.paymentTxnId 是 After Deposit 场景的核心字段，缺失会被
    // 后端拒绝（此前误标"选填"且这个值曾被错误地当成内部 txnId 使用，从未真正提交给 Sumsub，
    // 是导致该接口一直 404 的原因之一，见 2026-08-08 修复）
    // Required: the official Sumsub docs mandate info.paymentTxnId as the core field for the After
    // Deposit scenario; omitting it is now rejected by the backend (previously mislabeled optional,
    // and this value used to be mistakenly used as our internal txnId, never actually submitted to
    // Sumsub — one of the causes of this endpoint's persistent 404, see the 2026-08-08 fix)
    paymentTxnId: v('ic-c-paytx'),
    env: currentEnv,
    topBarCredentialId: currentCredentialId || undefined,
  };
  if (!body.userId || !body.toWallet || !body.fromWallet || !body.amount || !body.currencyCode) {
    alert('请完整填写 userId、我方钱包、发送方钱包、金额、币种');
    return;
  }
  if (!body.paymentTxnId) {
    alert('请填写链上交易哈希 paymentTxnId（Sumsub 官方要求 After Deposit 场景必须提供）');
    return;
  }
  show('ic-create-res', { status: '提交中...' }, 'info');
  // 同 submitDirectTravelRule()：提交期间禁用按钮，防止重复点击并发创建多条独立的 Sumsub 记录
  // Same as submitDirectTravelRule(): disable the button while in flight, preventing a repeat click
  // from concurrently creating multiple independent Sumsub records
  const btn = g('btn-ic-create');
  btn.disabled = true;
  try {
    const d = await api('/api/tr/txns/inbound', 'POST', body);
    show('ic-create-res', d, d.success ? 'ok' : 'er');
  } catch (e) { show('ic-create-res', { error: e.message }, 'er'); }
  finally { btn.disabled = false; }
}

// ── 公司出金自动化（场景1：本公司客户 → 外公司客户） ─────────
// Company outbound automation (Scenario 1: our company client → external company client)
let _companyClients = [];

async function loadCompanyClients() {
  try {
    const d = await api('/api/company-clients');
    if (!d.success) return;
    _companyClients = d.data || [];
    renderCompanyClientList(_companyClients);
    fillCompanyClientSelect('cv-client', _companyClients, '— 请选择 —');
    fillCompanyClientSelect('ce-client', _companyClients, '全部');
    fillCompanyClientSelect('cpd-client', _companyClients, '— 不关联 —');
    fillCompanyClientSelect('ds-sender-select', _companyClients, '— 请选择 —');
    fillCompanyClientSelect('o-sender-client-select', _companyClients, '— 手动输入 —');
    fillCompanyClientSelect('ic-benef-select', _companyClients, '— 手动输入 —');
    fillCompanyClientSelect('trr-ae-client', _companyClients, '全部');
  } catch {}
}

function fillCompanyClientSelect(selectId, list, placeholder) {
  const sel = g(selectId);
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = `<option value="">${placeholder}</option>`
    + list.map(c => `<option value="${c.id}">#${c.id} ${c.company_info?.companyName || c.external_user_id}（${c.status}/${c.kyb_status}）</option>`).join('');
  if (list.some(c => String(c.id) === prev)) sel.value = prev;
}

const _ccStatusBadge = (s) => ({
  draft            : '<span style="color:#9ca3af">draft</span>',
  applicant_created: '<span style="color:#6b7280">applicant_created</span>',
  active           : '<span style="color:#059669">✅ active</span>',
  disabled         : '<span style="color:#991b1b">disabled</span>',
}[s] || s);
const _ccKybBadge = (s) => ({
  pending : '<span style="color:#92400e">⏳ pending</span>',
  approved: '<span style="color:#059669">✅ approved</span>',
  rejected: '<span style="color:#991b1b">❌ rejected</span>',
}[s] || s);

// 通知邮箱可能是英文分号分隔的多个地址（见 validateNotifyEmail()），列表里逐个换行展示，
// 比挤在一行更容易看清有几个收件人
// The notify email may be multiple semicolon-separated addresses (see validateNotifyEmail()) —
// displayed one per line in the list, easier to scan how many recipients there are than crammed
// onto a single line
function _ccNotifyEmailList(notifyEmail) {
  if (!notifyEmail) return '-';
  return notifyEmail.split(';').map(e => e.trim()).filter(Boolean).join('<br/>');
}

async function editCompanyClientNotifyEmail(clientId, current) {
  const input = prompt('通知邮箱（多个用英文分号 ; 分隔）：', current || '');
  if (input === null) return; // 用户取消 / user cancelled
  try {
    const d = await api(`/api/company-clients/${clientId}`, 'PATCH', { notifyEmail: input || null });
    if (!d.success) throw new Error(JSON.stringify(d.error));
    await loadCompanyClients();
  } catch (e) {
    alert(`更新失败: ${e.message}`);
  }
}

function renderCompanyClientList(list) {
  const el = g('cc-list');
  if (!list.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">尚未登记任何公司客户</div>';
    return;
  }
  // 冻结列（ID / 公司名/externalUserId）必须配合 table-layout:fixed 使用——不固定布局时浏览器会
  // 按内容自动撑宽每一列，实际渲染宽度和 sticky 单元格里硬编码的 left/width 对不上,就会出现
  // "文字被遮挡""滚动后内容跑到冻结区左边"这类错位（本页 ellipsisCell()/wrapCell() 头部注释
  // 记录过同一个坑）。table-layout:fixed 下每列宽度由第一行 th 的 width 决定，因此这里给全部
  // 9 列都显式定宽（总和刚好等于下面 table 的 min-width，避免比这更窄的视口把列继续压缩变形）。
  // Frozen columns (ID / company name+externalUserId) must be paired with table-layout:fixed —
  // without it the browser auto-sizes each column to fit its content, and the actual rendered width
  // won't match the sticky cells' hardcoded left/width, producing exactly this kind of misalignment
  // ("text gets covered", "content ends up to the left of the frozen area after scrolling") — the
  // header comments on this page's ellipsisCell()/wrapCell() already document the same pitfall. With
  // table-layout:fixed, every column's width is dictated by the first row's th width, so all 9
  // columns are given an explicit width below (summing to the table's min-width, so a narrower
  // viewport doesn't squash them out of shape).
  const ccColWidths = [44, 190, 150, 150, 170, 90, 90, 170, 300];
  const ccTableMinWidth = ccColWidths.reduce((a, b) => a + b, 0);
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;min-width:${ccTableMinWidth}px;border-collapse:collapse;table-layout:fixed;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px;position:sticky;left:0;z-index:1;width:${ccColWidths[0]}px;background:#fff">ID</th>
        <th style="padding:6px 4px;position:sticky;left:${ccColWidths[0]}px;z-index:1;width:${ccColWidths[1]}px;background:#fff;border-right:2px solid #e5e7eb">公司名 / externalUserId</th>
        <th style="padding:6px 4px;width:${ccColWidths[2]}px">levelName</th>
        <th style="padding:6px 4px;width:${ccColWidths[3]}px">Workspace</th>
        <th style="padding:6px 4px;width:${ccColWidths[4]}px">applicantId</th>
        <th style="padding:6px 4px;width:${ccColWidths[5]}px">状态</th>
        <th style="padding:6px 4px;width:${ccColWidths[6]}px">KYB</th>
        <th style="padding:6px 4px;width:${ccColWidths[7]}px">通知邮箱</th>
        <th style="padding:6px 4px;width:${ccColWidths[8]}px"></th>
      </tr></thead>
      <tbody>
        ${list.map(c => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px;position:sticky;left:0;z-index:1;width:${ccColWidths[0]}px;background:#fff;overflow:hidden">${c.id}</td>
            <td style="padding:6px 4px;position:sticky;left:${ccColWidths[0]}px;z-index:1;width:${ccColWidths[1]}px;background:#fff;border-right:2px solid #e5e7eb;overflow:hidden;word-break:break-all">${c.company_info?.companyName || '-'}<br/><span style="color:#9ca3af;font-size:11px">${c.external_user_id}</span></td>
            <td style="padding:6px 4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${c.level_name || ''}"><code style="font-size:11px">${c.level_name || '-'}</code></td>
            <td style="padding:6px 4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${c.fireblocks_workspace_id || ''}">${fbWorkspaceLabel(c.fireblocks_workspace_id)}</td>
            <td style="padding:6px 4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${c.sumsub_applicant_id || ''}"><code style="font-size:11px">${c.sumsub_applicant_id || '-'}</code></td>
            <td style="padding:6px 4px">${_ccStatusBadge(c.status)}</td>
            <td style="padding:6px 4px">${_ccKybBadge(c.kyb_status)}</td>
            <td style="padding:6px 4px;word-break:break-all">${_ccNotifyEmailList(c.notify_email)}</td>
            <td style="padding:6px 4px">
              ${c.sumsub_applicant_id ? `<button class="btn g" style="font-size:11px;padding:3px 10px;margin-bottom:2px" onclick="refreshCompanyClientKyb(${c.id})">🔄 刷新 KYB</button>` : ''}
              <button class="btn g" style="font-size:11px;padding:3px 10px;margin-bottom:2px" onclick="generateCompanyClientWebsdkLink(${c.id})">🔗 生成 WebSDK 链接</button>
              <button class="btn g" style="font-size:11px;padding:3px 10px;margin-bottom:2px" onclick="editCompanyClientNotifyEmail(${c.id}, '${(c.notify_email || '').replace(/'/g, "\\'")}')">✏️ 编辑通知邮箱</button>
              ${c.status === 'disabled'
                ? `<button class="btn g" style="font-size:11px;padding:3px 10px;margin-bottom:2px" onclick="setCompanyClientStatus(${c.id}, 'active')">✅ 启用</button>`
                : `<button class="btn g" style="font-size:11px;padding:3px 10px;margin-bottom:2px" onclick="setCompanyClientStatus(${c.id}, 'disabled')">🚫 停用</button>`}
              <button class="btn g" style="font-size:11px;padding:3px 10px" onclick="deleteCompanyClient(${c.id})">🗑️ 删除</button>
            </td>
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    <div style="color:#9ca3af;font-size:11px;margin-top:8px">共 ${list.length} 个客户</div>`;
}

// 停用/启用：改 status 字段。停用后 findClientByVaultOrAddress() 立即把这个客户从出金自动化
// 匹配里排除（WHERE status != 'disabled'，见 company-client-persistence-service.js），
// 是比硬删除风险更低的"临时下线"手段——不会像删除那样级联清掉 Vault 绑定/自动化历史。
// Disable/enable: toggles the status field. Once disabled, findClientByVaultOrAddress() immediately
// excludes this client from outbound automation matching (WHERE status != 'disabled', see
// company-client-persistence-service.js) — a lower-risk "take offline temporarily" option than a
// hard delete, since it doesn't cascade-clear Vault bindings/automation history the way delete does.
async function setCompanyClientStatus(clientId, status) {
  try {
    const d = await api(`/api/company-clients/${clientId}`, 'PATCH', { status });
    if (!d.success) throw new Error(JSON.stringify(d.error));
    await loadCompanyClients();
  } catch (e) { alert(`操作失败: ${e.message}`); }
}

// 硬删除，级联清理 Vault 绑定 + 自动化事件历史，解除（不删除）地址簿关联条目——具体语义见后端
// company-client-persistence-service.js 的 deleteClient() 头部注释。不可逆，弹窗二次确认。
// Hard delete, cascading cleanup of Vault bindings + automation event history, unlinking (not
// deleting) directory entries — see the backend's deleteClient() header comment for the exact
// semantics. Irreversible, double-confirmed via a dialog.
async function deleteCompanyClient(clientId) {
  const ok = confirmTwice(
    `确认删除客户 #${clientId}？`,
    `再次确认：会一并删除其 Vault 绑定和自动化事件历史；已关联的地址簿条目会保留，只解除关联。\n\n此操作不可撤销，真的要继续吗？`
  );
  if (!ok) return;
  try {
    const d = await api(`/api/company-clients/${clientId}`, 'DELETE');
    if (!d.success) throw new Error(JSON.stringify(d.error));
    await loadCompanyClients();
  } catch (e) { alert(`删除失败: ${e.message}`); }
}

// 手动刷新 KYB 状态：直接查 Sumsub 当前 applicant 详情，不等 applicantReviewed webhook
// （webhook 因故没收到/处理失败时用这个手动补齐本地状态）
// Manually refreshes KYB status: queries Sumsub for the applicant's current detail directly,
// instead of waiting for the applicantReviewed webhook (use this to manually backfill local state
// when the webhook was missed/failed to process)
async function refreshCompanyClientKyb(clientId) {
  try {
    const d = await api(`/api/company-clients/${clientId}/refresh-kyb`, 'POST', { topBarCredentialId: currentCredentialId || undefined });
    if (d.success) {
      await loadCompanyClients();
    } else {
      alert(`刷新失败: ${JSON.stringify(d.error)}`);
    }
  } catch (e) { alert(`刷新失败: ${e.message}`); }
}

async function createCompanyClient() {
  const body = {
    externalUserId: v('cc-uid'),
    fireblocksWorkspaceId: v('cc-ws'),
    levelName: v('cc-level'),
    companyName: v('cc-companyname'),
    country: v('cc-country'),
    registrationNumber: v('cc-regnum') || undefined,
    notifyEmail: v('cc-email') || undefined,
    // 凭证解析只看页面顶部选择 + 系统默认（2026-08-08 用户明确约定），env 仅作最后一档兜底，
    // 与顶部当前显示的环境徽章保持一致，见 sumsub-credential-resolver.js
    env: currentEnv,
    topBarCredentialId: currentCredentialId || undefined,
  };
  if (!body.externalUserId || !body.fireblocksWorkspaceId || !body.levelName || !body.companyName || !body.country) {
    alert('请完整填写 externalUserId、Workspace ID、levelName、公司名称、注册国家');
    return;
  }
  show('cc-res', { status: '创建中（正在调用 Sumsub 建 applicant）...' }, 'info');
  try {
    const d = await api('/api/company-clients', 'POST', body);
    show('cc-res', d, d.success ? 'ok' : 'er');
    if (d.success) await loadCompanyClients();
  } catch (e) { show('cc-res', { error: e.message }, 'er'); }
}

// ── 导入已有客户（该企业 Applicant 已在 Sumsub 侧存在，跳过创建步骤）────────
// Import existing client (the company applicant already exists on the Sumsub side, skips creation)
let _ciApplicant = null; // 上一次查询成功的 applicant 预览数据，导入时复用其 applicantId，避免重复解析输入框 / the last successfully queried applicant preview, reused for its applicantId at import time instead of re-parsing the input field

// 第一步：按 applicantId 查询 Sumsub，展示预览（公司信息/levelName/审核状态/是否已导入过），
// 不写入任何数据。查询成功且未导入过时才显示 Workspace/邮箱字段 + 导入按钮。
// Step 1: looks up Sumsub by applicantId and shows a preview (company info/levelName/review
// status/whether already imported) — writes nothing. The Workspace/email fields + import button
// only appear once the lookup succeeds and it hasn't already been imported.
async function lookupImportApplicant() {
  const applicantId = v('ci-applicantid');
  if (!applicantId) { alert('请输入 applicantId'); return; }

  g('ci-preview').innerHTML = '';
  g('ci-bind-fields').style.display = 'none';
  g('ci-import-btn-row').style.display = 'none';
  _ciApplicant = null;

  show('ci-res', { status: '查询中...' }, 'info');
  try {
    const d = await api(`/api/company-clients/lookup/${encodeURIComponent(applicantId)}?env=${encodeURIComponent(currentEnv)}${credQS()}`);
    if (!d.success) { show('ci-res', d, 'er'); return; }
    _ciApplicant = d.data;
    renderImportPreview(d.data);
    if (d.data.alreadyImported) {
      show('ci-res', { status: '查询成功，但该 applicantId 已经导入过，详见上方提示' }, 'info');
    } else {
      show('ci-res', { status: '查询成功，请确认上方信息后选择 Workspace 完成导入' }, 'ok');
      g('ci-bind-fields').style.display = '';
      g('ci-import-btn-row').style.display = '';
    }
  } catch (e) { show('ci-res', { error: e.message }, 'er'); }
}

function renderImportPreview(info) {
  const warn = info.alreadyImported
    ? `<div style="color:#991b1b;font-weight:700;margin-top:8px">⚠️ 该 applicantId 已经导入过（本地客户 #${info.alreadyImported.clientId}，状态 ${info.alreadyImported.status}），不能重复导入</div>`
    : '';
  g('ci-preview').innerHTML = `
    <div style="border:1.5px solid #e5e7eb;border-radius:8px;padding:10px 12px;margin-top:10px;font-size:12px;line-height:1.9">
      <div><strong>applicantId：</strong><code>${info.applicantId}</code></div>
      <div><strong>externalUserId：</strong>${info.externalUserId || '-'}</div>
      <div><strong>类型：</strong>${info.type || '-'}</div>
      <div><strong>公司名称：</strong>${info.companyInfo?.companyName || '-'}</div>
      <div><strong>注册号：</strong>${info.companyInfo?.registrationNumber || '-'}</div>
      <div><strong>注册国家：</strong>${info.companyInfo?.country || '-'}</div>
      <div><strong>levelName：</strong><code>${info.levelName || '-'}</code></div>
      <div><strong>审核状态：</strong>${info.reviewStatus || '-'}${info.reviewAnswer ? `（${info.reviewAnswer}）` : ''}</div>
      <div><strong>Email：</strong>${info.email || '-'}</div>
      ${warn}
    </div>`;
}

// 第二步：确认预览信息无误后，选好 Workspace + 通知邮箱提交导入——只调用本系统的
// POST /api/company-clients/import（跳过 Sumsub 创建 applicant），成功后刷新客户列表并清空表单。
// Step 2: once the preview looks right, pick a Workspace + notify email and submit the import —
// calls only this system's POST /api/company-clients/import (skipping Sumsub applicant creation),
// refreshing the client list and clearing the form on success.
async function importCompanyClient() {
  if (!_ciApplicant) { alert('请先查询 applicantId'); return; }
  const fireblocksWorkspaceId = v('ci-ws');
  if (!fireblocksWorkspaceId) { alert('请选择要关联的 Fireblocks Workspace'); return; }

  show('ci-res', { status: '导入中...' }, 'info');
  try {
    const d = await api('/api/company-clients/import', 'POST', {
      applicantId: _ciApplicant.applicantId,
      fireblocksWorkspaceId,
      notifyEmail: v('ci-email') || undefined,
      env: currentEnv,
      topBarCredentialId: currentCredentialId || undefined,
    });
    show('ci-res', d, d.success ? 'ok' : 'er');
    if (d.success) {
      await loadCompanyClients();
      _ciApplicant = null;
      g('ci-applicantid').value = '';
      g('ci-email').value = '';
      g('ci-preview').innerHTML = '';
      g('ci-bind-fields').style.display = 'none';
      g('ci-import-btn-row').style.display = 'none';
    }
  } catch (e) { show('ci-res', { error: e.message }, 'er'); }
}

// 生成外部 WebSDK 链接（Permalink）：userId/levelName/env 均直接取自该客户登记时保存的值，
// 不再由人工重新输入——官方文档明确要求创建 Applicant 与生成链接两步的 levelName 必须完全一致，
// 复用登记记录上的值可以从根本上避免这个手填错位的风险。ttlInSecs 固定为 86400（24 小时），
// 对应 POST /resources/sdkIntegrations/levels/-/websdkLink。
// Generates an external WebSDK link (Permalink): userId/levelName/env are all read directly from
// the values saved at this client's registration, no longer manually re-entered — the official docs
// explicitly require the levelName used in Applicant creation and link generation to match exactly,
// and reusing the value stored on the registration record eliminates that mismatch risk at the
// source. ttlInSecs is fixed at 86400 (24 hours). Maps to POST
// /resources/sdkIntegrations/levels/-/websdkLink.
async function generateCompanyClientWebsdkLink(clientId) {
  const client = _companyClients.find(c => c.id === clientId);
  if (!client) { alert('未找到该客户'); return; }
  if (!client.level_name) { alert('该客户登记时未保存 levelName，请先在客户管理里补充登记（旧数据需重新创建）'); return; }

  show('cc-res', { status: `正在为 #${clientId} 生成 WebSDK 链接...` }, 'info');
  try {
    const d = await api('/api/company-clients/websdk-link', 'POST', {
      userId: client.external_user_id,
      levelName: client.level_name,
      ttlInSecs: 86400,
      env: client.env,
      topBarCredentialId: currentCredentialId || undefined,
    });
    show('cc-res', d, d.success ? 'ok' : 'er');
  } catch (e) { show('cc-res', { error: e.message }, 'er'); }
}

// 按支付方式类型切换必填字段的显示（cryptoWallet: Vault/币种/链；bankCard: 姓名+有效期；
// bankAccount: 姓名；eWallet: 子类型；other: 仅账户标识）
// Toggles which required fields are shown per payment method type (cryptoWallet: Vault/currency/
// chain; bankCard: name+validUntil; bankAccount: name; eWallet/other: subType — 官方文档示例未列出
// other 需要 subType，但实测 Sumsub 沙盒账号会拒绝缺失 subType 的 other 请求，故与 eWallet 一致展示
// eWallet/other: subType — the official doc example doesn't list subType as required for other,
// but a live sandbox test confirmed Sumsub rejects an other request missing it, so it's shown the
// same as eWallet)
function onCvTypeChange() {
  const type = v('cv-type');
  g('cv-crypto-fields').style.display     = type === 'cryptoWallet' ? 'flex' : 'none';
  g('cv-fullname-field').style.display    = (type === 'bankCard' || type === 'bankAccount') ? 'flex' : 'none';
  g('cv-validuntil-field').style.display  = type === 'bankCard' ? 'flex' : 'none';
  g('cv-subtype-field').style.display     = (type === 'eWallet' || type === 'other') ? 'flex' : 'none';
  const labels = {
    cryptoWallet: '账户标识 accountIdentifier（钱包地址，可选留空仅做 Vault 绑定）',
    bankCard: '账户标识 accountIdentifier（卡号，如 12345678*4321）',
    bankAccount: '账户标识 accountIdentifier（IBAN/账号，如 DE75512108001245126199）',
    eWallet: '账户标识 accountIdentifier（账号，如 A0AAAAA00AAAA）',
    other: '账户标识 accountIdentifier',
  };
  g('cv-address-label').textContent = labels[type] || labels.other;
}

async function addCompanyClientVault() {
  const clientId = v('cv-client');
  if (!clientId) { alert('请先选择客户'); return; }
  const paymentType = v('cv-type');
  const address = v('cv-address') || undefined;

  const body = { paymentType, address, topBarCredentialId: currentCredentialId || undefined };
  if (paymentType === 'cryptoWallet') {
    body.vaultAccountId = v('cv-vault') || undefined;
    body.currencyCode   = v('cv-currency') || undefined;
    body.cryptoChain    = v('cv-chain') || undefined;
    if (!body.vaultAccountId && !address) { alert('Vault Account ID 和账户标识至少填写一个'); return; }
    if (address && (!body.currencyCode || !body.cryptoChain)) { alert('填写账户标识时，币种和链为必填'); return; }
  } else if (paymentType === 'bankCard') {
    body.fullName   = v('cv-fullname');
    body.validUntil = v('cv-validuntil');
    if (!address || !body.fullName || !body.validUntil) { alert('bankCard 需填写账户标识、持有人姓名、有效期'); return; }
  } else if (paymentType === 'bankAccount') {
    body.fullName = v('cv-fullname');
    if (!address || !body.fullName) { alert('bankAccount 需填写账户标识、持有人姓名'); return; }
  } else if (paymentType === 'eWallet') {
    body.subType = v('cv-subtype');
    if (!address || !body.subType) { alert('eWallet 需填写账户标识、子类型'); return; }
  } else if (paymentType === 'other') {
    body.subType = v('cv-subtype');
    if (!address || !body.subType) { alert('other 需填写账户标识、子类型（实测 Sumsub 要求，官方文档示例未列出）'); return; }
  }

  show('cv-res', { status: '绑定中...' }, 'info');
  try {
    const d = await api(`/api/company-clients/${clientId}/vaults`, 'POST', body);
    show('cv-res', d, d.success ? 'ok' : 'er');
    if (d.success) await loadCompanyClientVaults(clientId);
  } catch (e) { show('cv-res', { error: e.message }, 'er'); }
}

async function loadCompanyClientVaults(clientId) {
  if (!clientId) { g('cv-list').innerHTML = ''; return; }
  try {
    const d = await api(`/api/company-clients/${clientId}/vaults`);
    if (!d.success) return;
    renderCompanyClientVaults(d.data || [], clientId);
  } catch {}
}

const _cvTypeBadge = (t) => ({
  cryptoWallet: '🪙 cryptoWallet',
  bankCard: '💳 bankCard',
  bankAccount: '🏦 bankAccount',
  eWallet: '📱 eWallet',
  other: '📎 other',
}[t] || t || '🪙 cryptoWallet');

// 按类型展示该行的关键信息（cryptoWallet 显示币种/链，bankCard/bankAccount 显示持有人姓名，
// eWallet 显示子类型），未适用的字段一律 "-"
// Displays each row's key details per type (cryptoWallet shows currency/chain,
// bankCard/bankAccount shows the holder's name, eWallet shows the subType); fields that don't
// apply always show "-"
function _cvTypeDetail(b) {
  switch (b.payment_type) {
    case 'bankCard':    return `${b.full_name || '-'} · 有效期 ${b.valid_until || '-'}`;
    case 'bankAccount': return b.full_name || '-';
    case 'eWallet':      return b.sub_type || '-';
    case 'cryptoWallet':
    default:
      return [b.currency_code, b.crypto_chain].filter(Boolean).join(' / ') || b.asset_id || '-';
  }
}

function renderCompanyClientVaults(list, clientId) {
  const el = g('cv-list');
  if (!list.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:8px;text-align:center">该客户尚未绑定任何 Payment</div>';
    return;
  }
  el.innerHTML = `
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">类型</th><th style="padding:6px 4px">Vault Account ID</th>
        <th style="padding:6px 4px">账户标识</th><th style="padding:6px 4px">详情</th><th style="padding:6px 4px">绑定时间</th>
        <th style="padding:6px 4px"></th>
      </tr></thead>
      <tbody>
        ${list.map(b => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px">${_cvTypeBadge(b.payment_type)}</td>
            <td style="padding:6px 4px"><code style="font-size:11px">${b.fireblocks_vault_account_id || '-'}</code></td>
            <td style="padding:6px 4px"><code style="font-size:11px;word-break:break-all">${b.address || '-'}</code></td>
            <td style="padding:6px 4px">${_cvTypeDetail(b)}</td>
            <td style="padding:6px 4px;color:#9ca3af">${new Date(b.created_at).toLocaleString()}</td>
            <td style="padding:6px 4px"><button class="btn d" style="font-size:11px;padding:3px 10px" onclick="deleteCompanyClientVault(${clientId}, ${b.id})">🗑️ 删除</button></td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}

// 删除一条 Vault/Payment 绑定：先删本地登记表，若该记录当初已关联到 Sumsub Payment Method
// （即绑定时填写了 accountIdentifier），再尝试从 Sumsub 侧一并删除。
// 目前 Sumsub 官方 API 文档只公开了 Add Payment Method（POST /resources/applicants/{id}/payments），
// 没有查到对应的删除/移除端点，因此这一步暂时跳过、只 console.warn 提示——如果后续确认了
// Sumsub 官方删除端点，可以在这里补上对应调用，不影响本地删除已经生效。
// Deletes a Vault/Payment binding: deletes the local registry row first, then — if that binding was
// originally linked to a Sumsub Payment Method (i.e. an accountIdentifier was filled in when it was
// created) — also attempts to delete it on the Sumsub side.
// As of now, Sumsub's public API docs only document Add Payment Method
// (POST /resources/applicants/{id}/payments), with no corresponding delete/remove endpoint found —
// so that step is skipped for now (just a console.warn) — once a real Sumsub delete endpoint is
// confirmed, the call can be added here without affecting the local deletion, which already works.
async function deleteCompanyClientVault(clientId, vaultId) {
  if (!confirm('确认删除该 Payment Method 绑定？（若之前已关联到 Sumsub，需要另外手动在 Sumsub 后台核实/清理，本系统未找到官方删除接口）')) return;
  try {
    await api(`/api/company-clients/${clientId}/vaults/${vaultId}`, 'DELETE');
    await loadCompanyClientVaults(clientId);
  } catch (e) { alert(`删除失败: ${e.message}`); }
}

// ── 从 Vault 地址缓存选择绑定（步骤3的第二种方式） ──────────
// Bind by selecting from the Vault address cache (a second way to do step 3)
// _vaultCachePickerList 缓存当前所选客户的 Workspace 下、这次 GET 请求返回的全部缓存地址
// （单次取够，不做分页——单个 Workspace 的地址数量通常远小于全局列表，见
// fireblocks-vault-address-service.js list() 的 pageSize 说明），筛选框在这份内存数据上做实时
// 前端过滤，不重新请求接口。
// _vaultCachePickerList caches the full set of cached addresses returned by this one GET request
// for the currently selected client's Workspace (fetched once, no pagination — a single
// Workspace's address count is usually far smaller than the global list, see the pageSize note on
// list() in fireblocks-vault-address-service.js); the filter box does live front-end filtering over
// this in-memory data, without re-querying the API.
let _vaultCachePickerList = [];

async function loadVaultCacheForClient(clientId) {
  const el = g('cv-cache-picker');
  g('cv-cache-filter').value = '';
  g('cv-cache-filter-asset').innerHTML = '<option value="">全部</option>';
  g('cv-cache-filter-vault').innerHTML = '<option value="">全部</option>';
  g('cv-cache-filter-bound').value = '';
  if (!clientId) {
    _vaultCachePickerList = [];
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">请先在上方选择客户</div>';
    return;
  }
  const client = _companyClients.find(c => String(c.id) === String(clientId));
  if (!client) return;
  el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">加载中...</div>';
  try {
    const d = await api(`/api/fireblocks/vault-addresses?workspaceId=${encodeURIComponent(client.fireblocks_workspace_id)}&pageSize=500`);
    _vaultCachePickerList = d.success ? (d.data || []) : [];
  } catch {
    _vaultCachePickerList = [];
  }
  populateVaultCacheFilterOptions();
  renderVaultCachePicker();
}

// 按当前已加载的 _vaultCachePickerList 提取"资产"/"Vault 账户"两个下拉框各自的候选值——
// 数据量大（单 Workspace 可能有上百条缓存地址）时，光靠关键字筛选框不够高效，下拉框能一步缩小范围
// Derives the candidate options for the "asset" / "Vault account" dropdowns from the currently
// loaded _vaultCachePickerList — when the data set is large (a single Workspace can have hundreds
// of cached addresses), a keyword box alone isn't efficient enough; dropdowns narrow it down in one step
function populateVaultCacheFilterOptions() {
  const assets = [...new Set(_vaultCachePickerList.map(a => a.asset_id).filter(Boolean))].sort();
  const vaults = [...new Set(_vaultCachePickerList.map(a => a.vault_account_name || a.vault_account_id).filter(Boolean))].sort();
  g('cv-cache-filter-asset').innerHTML = '<option value="">全部</option>' + assets.map(x => `<option value="${x}">${x}</option>`).join('');
  g('cv-cache-filter-vault').innerHTML = '<option value="">全部</option>' + vaults.map(x => `<option value="${x}">${x}</option>`).join('');
}

function filterVaultCachePicker() { renderVaultCachePicker(); }

function renderVaultCachePicker() {
  const el = g('cv-cache-picker');
  if (!_vaultCachePickerList.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">该客户所属 Workspace 尚未缓存任何地址，请先在「Fireblocks Webhook」页的「🏦 Vault 地址缓存」卡片同步</div>';
    return;
  }
  const keyword     = (v('cv-cache-filter') || '').toLowerCase();
  const assetFilter = v('cv-cache-filter-asset');
  const vaultFilter = v('cv-cache-filter-vault');
  const boundFilter = v('cv-cache-filter-bound'); // '' | 'bound' | 'unbound'

  const filtered = _vaultCachePickerList.filter(a => {
    if (keyword && ![a.address, a.vault_account_name, a.vault_account_id, a.asset_id, a.network].some(f => (f || '').toLowerCase().includes(keyword))) return false;
    if (assetFilter && a.asset_id !== assetFilter) return false;
    if (vaultFilter && (a.vault_account_name || a.vault_account_id) !== vaultFilter) return false;
    if (boundFilter === 'bound' && !a.bound_external_user_id) return false;
    if (boundFilter === 'unbound' && a.bound_external_user_id) return false;
    return true;
  });
  if (!filtered.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">没有匹配的地址</div>';
    return;
  }
  // 地址/资产/网络/链/Vault账户/绑定状态统一走共用的 ellipsisCell() 帮手截断——
  // 见该函数定义处的注释，table-layout:fixed 只固定列宽，不截断内容，每列必须单独处理
  // Address/asset/network-chain/Vault-account/bound-status all go through the shared
  // ellipsisCell() helper for truncation — see the comment where it's defined:
  // table-layout:fixed only fixes column widths, it doesn't truncate content, every column needs
  // its own handling
  el.innerHTML = `
    <table style="width:100%;border-collapse:collapse;font-size:12px;table-layout:fixed">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb;position:sticky;top:0;background:#fff">
        <th style="padding:6px 4px;width:28px"></th>
        <th style="padding:6px 4px;width:28%">地址</th>
        <th style="padding:6px 4px;width:14%">资产</th>
        <th style="padding:6px 4px;width:14%">网络/链</th>
        <th style="padding:6px 4px;width:26%">Vault 账户</th>
        <th style="padding:6px 4px;width:18%">绑定状态</th>
      </tr></thead>
      <tbody>
        ${filtered.map(a => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px"><input type="checkbox" class="cv-cache-cb" value="${a.id}"/></td>
            ${ellipsisCell(a.address, 'font-family:monospace')}
            ${ellipsisCell(a.asset_id || '-')}
            ${ellipsisCell(a.network || '-')}
            ${ellipsisCell(a.vault_account_name || a.vault_account_id || '-')}
            ${a.bound_external_user_id
              ? `<td style="padding:6px 4px">
                   <div style="font-size:11px;color:#f59e0b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${a.bound_external_user_id}">⚠️ 已绑定：${companyClientLabelByExternalId(a.bound_external_user_id)}</div>
                   <button type="button" class="btn g" style="font-size:10px;padding:2px 8px;margin-top:3px" onclick="unbindVaultCacheAddress(${a.id})">🔓 解绑</button>
                 </td>`
              : '<td style="padding:6px 4px"></td>'}
          </tr>`).join('')}
      </tbody>
    </table>
    <div style="color:#9ca3af;font-size:11px;margin-top:6px;padding:0 4px">共 ${filtered.length} / ${_vaultCachePickerList.length} 条（悬浮任意列可查看完整值）</div>`;
}

function toggleAllVaultCachePicker(checked) {
  document.querySelectorAll('#cv-cache-picker .cv-cache-cb').forEach(cb => { cb.checked = checked; });
}

// 只清除 fireblocks_vault_addresses.bound_external_user_id 这个缓存归属标记，不删除
// travel_rule_company_client_vaults 里已生效的 Payment Method 绑定记录（那条记录有独立的删除入口，
// 见下方"已绑定的 Payment"列表的删除按钮），也不调用 Sumsub。解绑成功后直接在本地已加载的
// _vaultCachePickerList 上更新该条并重新渲染，不重新拉取整个列表，避免打断用户当前的筛选状态。
// Only clears the fireblocks_vault_addresses.bound_external_user_id cache-ownership flag — does not
// delete the already-effective Payment Method binding row in travel_rule_company_client_vaults
// (that row has its own separate delete entry point, see the delete button on the "bound payments"
// list below), and does not call Sumsub. On success, patches the already-loaded
// _vaultCachePickerList in place and re-renders, instead of refetching the whole list, so the
// user's current filter selections aren't disturbed.
async function unbindVaultCacheAddress(addressId) {
  if (!confirm('确认解绑这条缓存地址的归属标记？\n\n解绑后该地址会在此列表恢复"未绑定"，可重新绑定给任意客户；不会删除该客户已生效的 Payment Method 绑定记录本身——如需删除那条记录，请在下方"已绑定的 Payment"列表里操作。')) return;
  try {
    const d = await api(`/api/fireblocks/vault-addresses/${addressId}/unbind`, 'POST');
    if (!d.success) { alert('解绑失败: ' + JSON.stringify(d.error)); return; }
    const item = _vaultCachePickerList.find(a => String(a.id) === String(addressId));
    if (item) item.bound_external_user_id = null;
    renderVaultCachePicker();
  } catch (e) { alert('解绑失败: ' + e.message); }
}

async function bindSelectedVaultCacheAddresses() {
  const clientId = v('cv-client');
  if (!clientId) { alert('请先选择客户'); return; }
  const ids = [...document.querySelectorAll('#cv-cache-picker .cv-cache-cb:checked')].map(cb => parseInt(cb.value, 10));
  if (!ids.length) { alert('请至少勾选一个地址'); return; }

  const alreadyBoundOwners = [...new Set(
    _vaultCachePickerList.filter(a => ids.includes(a.id) && a.bound_external_user_id).map(a => a.bound_external_user_id)
  )];
  if (alreadyBoundOwners.length
      && !confirm(`所选地址中有已绑定给其它客户的（${alreadyBoundOwners.join(', ')}），继续会把它们重新绑定给当前客户，确认继续？`)) {
    return;
  }

  show('cv-cache-res', { status: `绑定中(${ids.length} 个地址)...` }, 'info');
  try {
    const d = await api(`/api/company-clients/${clientId}/vaults/bind-from-cache`, 'POST', { vaultAddressIds: ids, topBarCredentialId: currentCredentialId || undefined });
    show('cv-cache-res', d, d.success ? 'ok' : 'er');
    if (d.success) {
      await loadCompanyClientVaults(clientId);
      await loadVaultCacheForClient(clientId);
    }
  } catch (e) { show('cv-cache-res', { error: e.message }, 'er'); }
}

async function loadCompanyAutomationEvents() {
  const companyClientId = v('ce-client') || undefined;
  const matchStatus = v('ce-status') || undefined;
  try {
    const params = new URLSearchParams();
    if (companyClientId) params.set('companyClientId', companyClientId);
    if (matchStatus) params.set('matchStatus', matchStatus);
    const d = await api(`/api/company-clients/automation-events?${params.toString()}`);
    if (!d.success) return;
    renderCompanyAutomationEvents(d.data || []);
  } catch {}
}

// 按 companyClientId 从已加载的 _companyClients 里解析出公司名，供事件监控列表展示；
// 查不到（客户已删除，或 _companyClients 尚未加载）则退回显示裸 ID，不阻断渲染
// Resolves a companyClientId to its company name from the already-loaded _companyClients list, for
// display in the event monitoring table; falls back to the bare ID (client deleted, or
// _companyClients not loaded yet) rather than blocking rendering
function companyClientLabel(companyClientId) {
  if (companyClientId == null) return '-';
  const client = _companyClients.find(c => c.id === companyClientId);
  const name = client?.company_info?.companyName;
  return name ? `${name} <span style="color:#9ca3af;font-size:11px">#${companyClientId}</span>` : `#${companyClientId}`;
}

// 按 externalUserId（而非上面的数字 id）从 _companyClients 里解析出公司名，供 Vault 地址缓存
// 「已绑定」标记展示——fireblocks_vault_addresses.bound_external_user_id 存的是 externalUserId，
// 不是 company_client 的数字 id，所以不能直接复用 companyClientLabel()。查不到（客户已删除，或
// 绑定来自缓存选择绑定流程之外的其它途径）则退回显示裸 externalUserId，不阻断渲染。
// Resolves a company name from _companyClients by externalUserId (not the numeric id above), for
// the Vault address cache's "bound" indicator — fireblocks_vault_addresses.bound_external_user_id
// stores the externalUserId, not the company_client's numeric id, so companyClientLabel() can't be
// reused directly. Falls back to the bare externalUserId when not found (client deleted, or the
// binding came from somewhere other than the "bind from cache" flow) rather than blocking rendering.
function companyClientLabelByExternalId(externalUserId) {
  if (!externalUserId) return '-';
  const client = _companyClients.find(c => c.external_user_id === externalUserId);
  const name = client?.company_info?.companyName;
  return name ? `${name} <span style="color:#9ca3af;font-size:10px">(${externalUserId})</span>` : externalUserId;
}

function renderCompanyAutomationEvents(rows) {
  const el = g('ce-list');
  if (!rows.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">暂无自动化事件</div>';
    return;
  }
  const matchBadge = (s) => ({
    matched_auto_submitted : '<span style="color:#059669">✅ 全自动提交</span>',
    matched_directory_fallback: '<span style="color:#0891b2">📇 地址簿全自动提交</span>',
    matched_websdk_fallback: '<span style="color:#4f6ef7">🔗 WebSDK 待补全</span>',
    matched_kyb_pending    : '<span style="color:#92400e">⏳ KYB 待通过（历史值，不再产生）</span>',
    matched_no_applicant   : '<span style="color:#991b1b">⛔ 缺少 Sumsub applicantId</span>',
    error                  : '<span style="color:#991b1b">❌ 出错</span>',
    no_client_match        : '<span style="color:#9ca3af">未匹配</span>',
  }[s] || s);
  const outcomeBadge = (s) => ({
    pending : '<span style="color:#6b7280">pending</span>',
    approved: '<span style="color:#059669">✅ approved</span>',
    rejected: '<span style="color:#991b1b">❌ rejected</span>',
    on_hold : '<span style="color:#92400e">⏸️ on_hold</span>',
  }[s] || s);

  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">FB 交易 ID</th><th style="padding:6px 4px">客户</th>
        <th style="padding:6px 4px">金额</th><th style="padding:6px 4px">匹配结果</th>
        <th style="padding:6px 4px">TR 结果</th><th style="padding:6px 4px">邮件</th><th style="padding:6px 4px">时间</th>
      </tr></thead>
      <tbody>
        ${rows.map(e => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px"><code style="font-size:11px">${e.fb_txn_id || '-'}</code></td>
            <td style="padding:6px 4px">${companyClientLabel(e.company_client_id)}</td>
            <td style="padding:6px 4px">${e.amount ?? '-'} ${e.currency_code || ''}</td>
            <td style="padding:6px 4px">${matchBadge(e.match_status)}</td>
            <td style="padding:6px 4px">${outcomeBadge(e.tr_outcome)}</td>
            <td style="padding:6px 4px">${e.email_sent ? `✅ ${e.email_to || ''}` : '-'}</td>
            <td style="padding:6px 4px;color:#9ca3af">${new Date(e.created_at).toLocaleString()}</td>
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    <div style="color:#9ca3af;font-size:11px;margin-top:8px">共 ${rows.length} 条事件</div>`;
}

// ── 交易对手地址簿 ────────────────────────────────────
// Counterparty address book
let _counterpartyDirectory = [];

function onCpdTypeChange() {
  const type = document.querySelector('input[name="cpd-type"]:checked').value;
  g('cpd-individual-fields').style.display = type === 'company' ? 'none' : 'flex';
  g('cpd-company-fields').style.display    = type === 'company' ? 'flex' : 'none';
  g('cpd-ceo-fields').style.display        = type === 'company' ? 'flex' : 'none';
}

function buildCpdInfo(type) {
  return type === 'company'
    ? { fullName: v('cpd-fullname'), fullNameEn: v('cpd-fullname-en') || undefined }
    : { firstName: v('cpd-fname'), lastName: v('cpd-lname'), firstNameEn: v('cpd-fname-en') || undefined, lastNameEn: v('cpd-lname-en') || undefined };
}

// CEO 信息整体选填；只要名/姓任一填了就都要填（与后端 buildCeoInfo() 校验一致），
// nameType 固定 birthName，前端不提供输入，交给后端写死
// CEO info is optional as a whole; if either first/last name is filled, both are required
// (matches the backend's buildCeoInfo() validation); nameType is fixed to birthName, no frontend
// input for it, hardcoded on the backend
function buildCpdCeo(type) {
  if (type !== 'company') return undefined;
  const firstName = v('cpd-ceo-fname');
  const lastName  = v('cpd-ceo-lname');
  if (!firstName && !lastName) return undefined;
  return { firstName, lastName, firstNameEn: v('cpd-ceo-fname-en') || undefined, lastNameEn: v('cpd-ceo-lname-en') || undefined };
}

// 非 null 时表示表单处于"编辑第 _cpdEditId 条"模式，提交走 PATCH 而不是 POST；
// 由 editCounterpartyDirectoryEntry() 置位，cancelEditCounterpartyDirectoryEntry() / 保存成功后清空。
// Non-null means the form is in "editing entry _cpdEditId" mode, submitting via PATCH instead of
// POST; set by editCounterpartyDirectoryEntry(), cleared by
// cancelEditCounterpartyDirectoryEntry() / on a successful save.
let _cpdEditId = null;

async function saveCounterpartyDirectoryEntry() {
  const type = document.querySelector('input[name="cpd-type"]:checked').value;
  const info = buildCpdInfo(type);
  if (type === 'company' && !info.fullName) { alert('请填写公司全称'); return; }
  if (type === 'individual' && (!info.firstName || !info.lastName)) { alert('请填写名/姓'); return; }
  if (!v('cpd-wallet')) { alert('请填写钱包地址'); return; }

  const ceo = buildCpdCeo(type);
  if (ceo && (!ceo.firstName || !ceo.lastName)) { alert('CEO 信息若填写，名/姓需同时填写'); return; }

  const body = {
    label: v('cpd-label') || undefined,
    counterpartyType: type,
    counterpartyInfo: info,
    ceo,
    walletAddress: v('cpd-wallet'),
    currencyCode: v('cpd-currency') || undefined,
    cryptoChain: v('cpd-chain') || undefined,
    vaspInternalId: v('cpd-vasp') || undefined,
    fireblocksWorkspaceId: v('cpd-ws') || undefined,
    companyClientId: v('cpd-client') || undefined,
    // env 不再由表单单独选择，改由服务端按页面顶部凭证选择解析（PATCH 更新时服务端本就不处理
    // env 字段，这里传 topBarCredentialId 只影响 POST 新建时打上的标签），见
    // counterparty-directory-routes.js
    topBarCredentialId: currentCredentialId || undefined,
    notes: v('cpd-notes') || undefined,
  };

  show('cpd-res', { status: _cpdEditId ? '更新中...' : '保存中...' }, 'info');
  try {
    const d = _cpdEditId
      ? await api(`/api/counterparties/${_cpdEditId}`, 'PATCH', body)
      : await api('/api/counterparties', 'POST', body);
    show('cpd-res', d, d.success ? 'ok' : 'er');
    if (d.success) {
      cancelEditCounterpartyDirectoryEntry();
      await loadCounterpartyDirectory();
    }
  } catch (e) { show('cpd-res', { error: e.message }, 'er'); }
}

// 把已有条目的字段填回"➕ 录入对手方"表单，切到编辑模式（提交按钮变"💾 更新"，
// 出现"✖ 取消编辑"），并把页面滚动到表单位置——复用同一套表单/校验逻辑，不用另建一套编辑弹窗。
// Fills an existing entry's fields back into the "Add Counterparty" form and switches to edit mode
// (submit button becomes "💾 Update", a "✖ Cancel edit" button appears), scrolling the page to the
// form — reuses the same form/validation logic rather than building a separate edit modal.
function editCounterpartyDirectoryEntry(id) {
  const e = _counterpartyDirectory.find(x => String(x.id) === String(id));
  if (!e) return;
  _cpdEditId = id;

  g('cpd-label').value = e.label || '';
  document.querySelector(`input[name="cpd-type"][value="${e.counterparty_type}"]`).checked = true;
  onCpdTypeChange();
  if (e.counterparty_type === 'company') {
    g('cpd-fullname').value    = e.counterparty_info?.fullName || '';
    g('cpd-fullname-en').value = e.counterparty_info?.fullNameEn || '';
    g('cpd-ceo-fname').value    = e.ceo_info?.firstName || '';
    g('cpd-ceo-lname').value    = e.ceo_info?.lastName || '';
    g('cpd-ceo-fname-en').value = e.ceo_info?.firstNameEn || '';
    g('cpd-ceo-lname-en').value = e.ceo_info?.lastNameEn || '';
  } else {
    g('cpd-fname').value    = e.counterparty_info?.firstName || '';
    g('cpd-lname').value    = e.counterparty_info?.lastName || '';
    g('cpd-fname-en').value = e.counterparty_info?.firstNameEn || '';
    g('cpd-lname-en').value = e.counterparty_info?.lastNameEn || '';
  }
  g('cpd-wallet').value   = e.wallet_address || '';
  g('cpd-vasp').value     = e.vasp_internal_id || '';
  g('cpd-currency').value = e.currency_code || '';
  g('cpd-chain').value    = e.crypto_chain || '';
  g('cpd-ws').value       = e.fireblocks_workspace_id || '';
  g('cpd-client').value   = e.company_client_id || '';
  g('cpd-notes').value    = e.notes || '';

  g('cpd-save-btn').textContent = '💾 更新';
  g('cpd-cancel-btn').style.display = '';
  g('cpd-save-btn').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function cancelEditCounterpartyDirectoryEntry() {
  _cpdEditId = null;
  g('cpd-save-btn').textContent = '➕ 保存';
  g('cpd-cancel-btn').style.display = 'none';
}

// 分页状态：每页固定 20 条（与后端 GET /api/counterparties 传 page 时的默认 pageSize 一致）
// Pagination state: fixed at 20 per page (matches the default pageSize when GET /api/counterparties is called with page)
let _cpdPage = 1;
const CPD_PAGE_SIZE = 20;

function onCpdSearchOrRefresh() {
  _cpdPage = 1;
  loadCounterpartyDirectory();
}

async function loadCounterpartyDirectory(page) {
  if (page) _cpdPage = page;
  const q = v('cpd-search');
  try {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    params.set('page', _cpdPage);
    params.set('pageSize', CPD_PAGE_SIZE);
    const d = await api(`/api/counterparties?${params.toString()}`);
    if (!d.success) return;
    _counterpartyDirectory = d.data || [];
    renderCounterpartyDirectoryList(_counterpartyDirectory, d.total || 0, d.page || _cpdPage);
    // 下拉框（出金 Step1/入金检查的"从地址簿选择"等）需要全量候选项，不受这里的分页影响——
    // 不传 page/pageSize 单独查一次全量列表来填充，与分页列表视图各自独立
    // The dropdowns (the "select from directory" pickers in Outbound Step 1 / Inbound Check, etc.)
    // need the full candidate list, unaffected by this view's pagination — queried separately
    // without page/pageSize to populate them, independent of the paginated list view
    try {
      const full = await api(`/api/counterparties${q ? `?q=${encodeURIComponent(q)}` : ''}`);
      if (full.success) fillCounterpartyDirectorySelects(full.data || []);
    } catch {}
  } catch {}
}

function cpdDisplayName(entry) {
  if (entry.label) return entry.label;
  return entry.counterparty_type === 'company'
    ? (entry.counterparty_info?.fullName || entry.wallet_address)
    : [entry.counterparty_info?.firstName, entry.counterparty_info?.lastName].filter(Boolean).join(' ') || entry.wallet_address;
}

// source='sumsub_verified'：出金 WebSDK 分支被 Sumsub 审核通过后自动捕获（见
// counterparty-profile-capture-service.js），带 applicant_id（这份档案是为哪个本方客户捕获的）；
// source='whitelist'：Fireblocks 白名单地址缓存同步时自动写入（见
// fireblocks-whitelist-address-service.js 的 syncWallets()），关联客户需要运营手动编辑选择；
// source='manual'（含历史数据/未设置的行）：本页手动录入。
// source='sumsub_verified': auto-captured once the outbound WebSDK branch's review is approved by
// Sumsub (see counterparty-profile-capture-service.js), carries applicant_id (which of our clients
// this profile was captured for); source='whitelist': auto-written when the Fireblocks whitelist
// address cache syncs (see syncWallets() in fireblocks-whitelist-address-service.js), the linked
// client needs to be manually edited/selected by staff; source='manual' (including legacy/unset
// rows): entered manually on this page.
function cpdSourceBadge(entry) {
  if (entry.source === 'sumsub_verified') return `<span style="color:#059669" title="applicantId=${entry.applicant_id || '-'}">Sumsub 验证</span>`;
  if (entry.source === 'whitelist')       return '<span style="color:#0891b2">白名单</span>';
  return '<span style="color:#6b7280">人工录入</span>';
}

function cpdTypeLabel(entry) {
  return entry.counterparty_type === 'company'
    ? '<span style="color:#4f6ef7">公司</span>'
    : '<span style="color:#6b7280">个人</span>';
}

function renderCounterpartyDirectoryList(list, total, page) {
  const el = g('cpd-list');
  if (!list.length) {
    el.innerHTML = `<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">${total ? '该页无数据' : '尚未录入任何对手方'}</div>`;
    return;
  }
  const totalPages = Math.max(Math.ceil((total || list.length) / CPD_PAGE_SIZE), 1);
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">名称</th><th style="padding:6px 4px">类型</th>
        <th style="padding:6px 4px">来源</th>
        <th style="padding:6px 4px">CEO</th>
        <th style="padding:6px 4px">钱包地址</th><th style="padding:6px 4px">Workspace</th>
        <th style="padding:6px 4px">关联客户</th><th style="padding:6px 4px"></th>
      </tr></thead>
      <tbody>
        ${list.map(e => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px">${cpdDisplayName(e)}</td>
            <td style="padding:6px 4px">${cpdTypeLabel(e)}</td>
            <td style="padding:6px 4px">${cpdSourceBadge(e)}</td>
            <td style="padding:6px 4px">${e.ceo_info ? [e.ceo_info.firstName, e.ceo_info.lastName].filter(Boolean).join(' ') : '-'}</td>
            <td style="padding:6px 4px"><code style="font-size:11px;word-break:break-all">${e.wallet_address}</code></td>
            <td style="padding:6px 4px" title="${e.fireblocks_workspace_id || ''}">${e.fireblocks_workspace_id ? fbWorkspaceLabel(e.fireblocks_workspace_id) : '-'}</td>
            <td style="padding:6px 4px">${e.company_client_id ? '#' + e.company_client_id : '-'}</td>
            <td style="padding:6px 4px;white-space:nowrap">
              <button class="btn g" style="font-size:11px;padding:3px 10px" onclick="editCounterpartyDirectoryEntry(${e.id})">✏️</button>
              <button class="btn g" style="font-size:11px;padding:3px 10px" onclick="deleteCounterpartyDirectoryEntry(${e.id})">🗑️</button>
            </td>
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    <div style="display:flex;align-items:center;justify-content:space-between;margin-top:8px">
      <span style="color:#9ca3af;font-size:11px">共 ${total ?? list.length} 条，第 ${page || 1}/${totalPages} 页</span>
      <div style="display:flex;gap:6px">
        <button type="button" class="btn g" style="font-size:11px;padding:3px 10px" ${(page || 1) <= 1 ? 'disabled' : ''} onclick="loadCounterpartyDirectory(${(page || 1) - 1})">‹ 上一页</button>
        <button type="button" class="btn g" style="font-size:11px;padding:3px 10px" ${(page || 1) >= totalPages ? 'disabled' : ''} onclick="loadCounterpartyDirectory(${(page || 1) + 1})">下一页 ›</button>
      </div>
    </div>`;
}

async function deleteCounterpartyDirectoryEntry(id) {
  const ok = confirmTwice('确认删除该对手方记录？', '再次确认：删除后无法恢复，真的要继续吗？');
  if (!ok) return;
  try {
    await api(`/api/counterparties/${id}`, 'DELETE');
    await loadCounterpartyDirectory();
  } catch (e) { alert(`删除失败: ${e.message}`); }
}

// 填充出金 Step1 / 入金检查 两处表单的「从地址簿选择」下拉框（全量地址簿，不按发送方过滤）。
// Direct-submit 的 ds-cpd-select 不在这里填——它需要按当前选中的发送方所属本公司客户过滤，
// 见下面的 loadDsSenderCounterparties()，与这里的全量填充是两套独立逻辑，避免互相覆盖。
// Fills the "select from directory" dropdowns in the Outbound Step 1 / Inbound check forms (the
// full, unfiltered directory). Direct-submit's ds-cpd-select is NOT filled here — it needs to be
// filtered by the currently selected sender's company client, see loadDsSenderCounterparties()
// below; kept as two independent code paths so they don't clobber each other.
function fillCounterpartyDirectorySelects(list) {
  const opts = list.map(e => `<option value="${e.id}">${e.counterparty_type === 'company' ? '🏢' : '🧑'} ${e.source === 'sumsub_verified' ? '✅' : ''} ${cpdDisplayName(e)} (${e.wallet_address.slice(0, 10)}...)</option>`).join('');
  ['o-cpd-select', 'ic-cpd-select'].forEach(id => {
    const sel = g(id);
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '<option value="">— 从地址簿选择 —</option>' + opts;
    if (list.some(e => String(e.id) === prev)) sel.value = prev;
  });
}

// 出金 Step1：选中后填充接收方钱包（+ 有值则一并填币种/链）
// Outbound Step 1: fills the recipient wallet on selection (+ currency/chain when present)
function onSelectOutboundDirectory() {
  const id = v('o-cpd-select');
  if (!id) return;
  const entry = _counterpartyDirectory.find(e => String(e.id) === id);
  if (!entry) return;
  g('o-to').value = entry.wallet_address;
  if (entry.currency_code) g('o-cur').value = entry.currency_code;
  if (entry.crypto_chain)  g('o-chain').value = entry.crypto_chain;
}

// Direct-submit：当前发送方下拉框（ds-cpd-select）实际展示的候选受益人集合——按 company_client_id
// 服务端过滤后的结果（GET /api/counterparties?companyClientId=X），与不做过滤的全局
// _counterpartyDirectory 是两个独立数组；onSelectDirectSubmitDirectory() 从这里查找选中项的
// 详情，而不是从可能包含其它客户对手方、或受「交易对手地址簿」页搜索框影响而不完整的全局数组查找。
// Direct-submit: the candidate beneficiaries actually shown in ds-cpd-select for the current
// sender — the server-side-filtered result by company_client_id (GET
// /api/counterparties?companyClientId=X), a separate array from the unfiltered global
// _counterpartyDirectory; onSelectDirectSubmitDirectory() looks up the selected entry's details
// from here, not from the global array (which may include other clients' counterparties, or be
// incomplete due to the search box on the "Counterparty Directory" page).
let _dsCounterparties = [];

// 按当前选中的发送方（本公司客户）过滤加载其关联的对手方地址簿——不再显示全部地址簿条目。
// companyClientId 为空（未选发送方）时清空下拉框，提示先选发送方，不回退显示全量列表。
// Loads the beneficiary directory scoped to the currently selected sender (company client) — no
// longer shows every directory entry. When companyClientId is empty (no sender chosen), clears the
// dropdown with a prompt to pick a sender first, rather than falling back to the full list.
async function loadDsSenderCounterparties(companyClientId) {
  const sel = g('ds-cpd-select');
  _dsCounterparties = [];
  if (!companyClientId) {
    sel.innerHTML = '<option value="">— 请先选择发送方 —</option>';
    return;
  }
  sel.innerHTML = '<option value="">加载中...</option>';
  try {
    const d = await api(`/api/counterparties?companyClientId=${encodeURIComponent(companyClientId)}`);
    _dsCounterparties = d.success ? (d.data || []) : [];
    if (!_dsCounterparties.length) {
      sel.innerHTML = '<option value="">该客户尚未关联任何地址簿对手方（可在「交易对手地址簿」页登记时选择关联客户）</option>';
      return;
    }
    sel.innerHTML = '<option value="">— 从地址簿选择 —</option>'
      + _dsCounterparties.map(e => `<option value="${e.id}">${e.counterparty_type === 'company' ? '🏢' : '🧑'} ${cpdDisplayName(e)} (${e.wallet_address.slice(0, 10)}...)</option>`).join('');
  } catch {
    sel.innerHTML = '<option value="">加载失败</option>';
  }
}

// Direct-submit：选中后填充受益人 Counterparty 全部字段 + 联动场景类型。
// 币种/网络不再从地址簿条目回填——那两个字段的权威来源是上方发送方选中的 Vault/地址
// （见 onSelectDirectSubmitSenderWallet()），这里改为核对地址簿条目自己记的币种/网络是否与
// 当前已填的一致，不一致就提示，而不是静默覆盖（覆盖有可能让实际提交的币种/网络和发送方钱包
// 实际能发送的资产对不上，这个错误不该被"地址簿选完就自动改字段"这个便利功能悄悄引入）。
// Direct-submit: fills all Counterparty fields on selection, and updates the scenario type
// accordingly. Currency/network are no longer backfilled from the directory entry — the
// authoritative source for those two fields is the sender's selected Vault/address above (see
// onSelectDirectSubmitSenderWallet()); instead, this now cross-checks whether the directory
// entry's own recorded currency/network agrees with what's already filled, warning on a mismatch
// rather than silently overwriting (overwriting could make the actually-submitted currency/network
// disagree with what the sender's wallet can actually send — an error that shouldn't be silently
// introduced by the "auto-fills fields when you pick from the directory" convenience feature).
function onSelectDirectSubmitDirectory() {
  const id = v('ds-cpd-select');
  if (!id) { checkDsCurrencyMismatch(); return; }
  const entry = _dsCounterparties.find(e => String(e.id) === id);
  if (!entry) return;

  const [appType] = v('ds-scenario').split('_');
  g('ds-scenario').value = `${appType}_${entry.counterparty_type}`;
  onScenarioChange();

  g('ds-cp-wallet').value      = entry.wallet_address || '';
  g('ds-cp-vasp').value        = entry.vasp_internal_id || '';
  g('ds-cp-fname').value       = entry.counterparty_info?.firstName || '';
  g('ds-cp-lname').value       = entry.counterparty_info?.lastName || '';
  g('ds-cp-fname-en').value    = entry.counterparty_info?.firstNameEn || '';
  g('ds-cp-lname-en').value    = entry.counterparty_info?.lastNameEn || '';
  g('ds-cp-fullname').value    = entry.counterparty_info?.fullName || '';
  g('ds-cp-fullname-en').value = entry.counterparty_info?.fullNameEn || '';
  // 地址簿未维护 registrationNumber/注册国家，清空以免残留上一次手动填写的值
  // The directory doesn't maintain registrationNumber/registration country; clear these so a
  // previous manual entry doesn't linger
  g('ds-cp-regnum').value      = '';
  g('ds-cp-addrcountry').value = '';

  checkDsCurrencyMismatch();
}

// 核对当前选中的受益人地址簿条目自己记录的币种/网络，是否与交易信息里当前的币种/链一致
// （后者应该始终来自发送方选中的 Vault/地址，见 onSelectDirectSubmitSenderWallet()）。
// 不一致时在受益人区块下方显示提示，一致或没有可比较的信息时隐藏提示。
// Cross-checks the currently selected beneficiary directory entry's own recorded currency/network
// against the transaction info section's current currency/chain (which should always come from the
// sender's selected Vault/address, see onSelectDirectSubmitSenderWallet()). Shows a warning under
// the beneficiary section on a mismatch; hides it when they agree or there's nothing to compare.
function checkDsCurrencyMismatch() {
  const hint = g('ds-currency-mismatch-hint');
  const id = v('ds-cpd-select');
  const entry = id ? _dsCounterparties.find(e => String(e.id) === id) : null;
  if (!entry) { hint.style.display = 'none'; return; }

  const cur = v('ds-currency');
  const chain = v('ds-chain');
  const mismatches = [];
  if (entry.currency_code && cur && entry.currency_code !== cur) {
    mismatches.push(`资产：地址簿记录为 ${entry.currency_code}，当前发送方选择为 ${cur}`);
  }
  if (entry.crypto_chain && chain && entry.crypto_chain !== chain) {
    mismatches.push(`网络：地址簿记录为 ${entry.crypto_chain}，当前发送方选择为 ${chain}`);
  }
  if (mismatches.length) {
    hint.style.display = 'block';
    hint.innerHTML = `⚠️ 币种/网络不匹配，请确认：${mismatches.join('；')}`;
  } else {
    hint.style.display = 'none';
  }
}

// ── 通用："选择本公司客户 → 取其绑定的 Vault/地址(交叉核对缓存取权威 asset_id/network) →
// 资产/网络二级筛选 → 选中具体地址" 流程，供出金 Direct-submit 发送方选择、入金检查受益方选择
// 两处复用（第三处的出金 Step 1 发送方选择目前还是更早期的简化版本，未接入这套筛选级联，
// 见 onSelectOutSenderClient()/onSelectOutSenderWallet()）。
// Generic "select a company client -> fetch its bound Vault/addresses (cross-referenced against
// the cache for authoritative asset_id/network) -> two-level asset/network filter -> pick a
// specific address" flow, shared by the outbound Direct-submit sender picker and the inbound
// beneficiary picker (a third spot, outbound Step 1's sender picker, still uses an earlier,
// simpler version that isn't wired into this filter cascade — see
// onSelectOutSenderClient()/onSelectOutSenderWallet()).

/**
 * 拉取指定本公司客户已绑定的 Vault/地址(travel_rule_company_client_vaults) + 该客户所属
 * Workspace 的 Vault 地址缓存，两者并行请求；每条绑定按 (vaultAccountId, address) 交叉核对缓存表，
 * 展开成该地址在缓存里匹配到的**全部**资产/网络组合（不再只取第一条）。
 *
 * 背景/修复：同一个 EVM 地址在同一个 Fireblocks Vault 账户下往往横跨多种资产（同一地址能收
 * ETH_TEST5、也能收该链上其它测试资产/自定义 token），但 travel_rule_company_client_vaults
 * 绑定时通常只按"当时看到的那一种资产"登记了一行——此前这里对每条绑定只用 .find() 取缓存里第一条
 * 匹配的资产行，导致即使缓存里明明同步到了该地址的其它资产（如 ETH_TEST5），选择器里也只会出现
 * 绑定行原本登记的那一种，选别的资产会"明明地址存在却选不到"。现在改为按地址(+vaultAccountId)
 * 展开缓存里全部匹配行，让同一个已绑定地址在两级筛选器里对它实际支持的每种资产都可选；缓存完全
 * 未命中时（如银行卡/银行账户等非链上支付方式）才退回绑定表自己的 currency_code/crypto_chain。
 *
 * Fetches the given company client's bound Vault/addresses (travel_rule_company_client_vaults) +
 * that client's Workspace's Vault address cache, in parallel; each binding is cross-referenced
 * against the cache by (vaultAccountId, address) and expanded into **every** matching asset/network
 * combination found in the cache (no longer just the first one).
 *
 * Background/fix: the same EVM address on the same Fireblocks Vault account often spans multiple
 * assets (one address can receive ETH_TEST5 as well as other testnet/custom-token assets on the same
 * chain), but a travel_rule_company_client_vaults binding is usually recorded as a single row for
 * "whichever asset was seen at bind time" — this previously used .find() to grab only the first
 * matching cache row per binding, so even when the cache had since synced other assets at that same
 * address (e.g. ETH_TEST5), the picker would only ever offer the one asset the binding row happened
 * to be tagged with — "the address clearly exists but can't be selected" for any other asset. Now
 * every matching cache row per address(+vaultAccountId) is expanded into its own candidate, so an
 * already-bound address is selectable under every asset it actually supports; only falls back to the
 * binding table's own currency_code/crypto_chain when the cache has zero matches at all (e.g.
 * non-on-chain payment methods like bank cards/accounts).
 * @param {object} client - _companyClients 中的一条记录 / a record from _companyClients
 * @returns {Promise<Array<{address, vaultLabel, assetId, network}>>}
 */
async function fetchClientVaultBindings(client) {
  const [bindingsResp, cacheResp] = await Promise.all([
    api(`/api/company-clients/${client.id}/vaults`),
    api(`/api/fireblocks/vault-addresses?workspaceId=${encodeURIComponent(client.fireblocks_workspace_id)}&pageSize=500`),
  ]);
  const bindings = bindingsResp.success ? (bindingsResp.data || []).filter(b => b.address) : [];
  const cache    = cacheResp.success ? (cacheResp.data || []) : [];

  const results = [];
  const seen = new Set(); // 同一地址可能被多条绑定行/多次匹配展开出重复的 (address, assetId, network) 组合，按此去重
                           // the same address may get expanded into duplicate (address, assetId, network) combos across bindings/matches — dedup by this
  const push = (address, vaultLabel, assetId, network) => {
    const key = `${address}::${assetId}::${network}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ address, vaultLabel, assetId, network });
  };

  bindings.forEach(b => {
    const vaultMatches = b.fireblocks_vault_account_id
      ? cache.filter(a => a.address === b.address && String(a.vault_account_id) === String(b.fireblocks_vault_account_id))
      : [];
    const matches = vaultMatches.length ? vaultMatches : cache.filter(a => a.address === b.address);
    if (matches.length) {
      matches.forEach(cached => push(b.address, cached.vault_account_name || b.fireblocks_vault_account_id || '', cached.asset_id || b.currency_code || '', cached.network || b.crypto_chain || ''));
    } else {
      push(b.address, b.fireblocks_vault_account_id || '', b.currency_code || '', b.crypto_chain || '');
    }
  });
  return results;
}

/** 用一组绑定记录的去重后的 assetId/network 填充两个筛选下拉框（不预选任何一项） */
/** Fills the two filter dropdowns with the deduplicated assetId/network values from a set of bindings (nothing pre-selected) */
function populateAssetNetworkFilterOptions(assetSelId, networkSelId, bindings) {
  const assets   = [...new Set(bindings.map(x => x.assetId).filter(Boolean))].sort();
  const networks = [...new Set(bindings.map(x => x.network).filter(Boolean))].sort();
  g(assetSelId).innerHTML   = '<option value="">全部</option>' + assets.map(x => `<option value="${x}">${x}</option>`).join('');
  g(networkSelId).innerHTML = '<option value="">全部</option>' + networks.map(x => `<option value="${x}">${x}</option>`).join('');
}

/** 按当前两个筛选下拉框的选择，从绑定记录里过滤出候选钱包，填进最终的地址选择框（不预选任何一项） */
/** Filters the bindings by the two filter dropdowns' current selections, filling the final wallet-select with the candidates (nothing pre-selected) */
function renderVaultWalletOptions(walletSelId, assetSelId, networkSelId, bindings) {
  const assetFilter   = v(assetSelId);
  const networkFilter = v(networkSelId);
  const candidates = bindings.filter(b =>
    (!assetFilter || b.assetId === assetFilter) && (!networkFilter || b.network === networkFilter)
  );
  const sel = g(walletSelId);
  if (!candidates.length) { sel.innerHTML = '<option value="">没有匹配的地址</option>'; return; }
  sel.innerHTML = '<option value="">— 请选择 —</option>'
    + candidates.map(b => `<option value="${b.address}" data-asset="${b.assetId}" data-network="${b.network}">${b.vaultLabel ? `[${b.vaultLabel}] ` : ''}${b.address}${b.assetId ? ` (${b.assetId}${b.network && b.network !== b.assetId ? '/' + b.network : ''})` : ''}</option>`).join('');
}

// 当前所选发送方客户、经过缓存交叉核对后的已绑定钱包列表（见 onSelectDirectSubmitSender()），
// 供 renderDsSenderWalletOptions() 的两级筛选下拉框读取
// The currently selected sender client's bound wallets, cross-referenced against the cache (see
// onSelectDirectSubmitSender()) — read by renderDsSenderWalletOptions()'s two filter dropdowns
let _dsSenderBindings = [];

// 当前选中发送方（本公司客户）已有的 Sumsub applicantId，供 getDirectSubmitPayload() 带上——
// 有值时后端会改走"为已存在 Applicant 提交"的接口，而不是隐式创建新 Applicant 的通配符接口。
// 手动输入模式、或选中的客户还没有 sumsub_applicant_id（KYB 还没建完）时保持 null。
// The currently selected sender (company client)'s existing Sumsub applicantId, forwarded by
// getDirectSubmitPayload() — when set, the backend switches to the "submit for existing Applicant"
// endpoint instead of the wildcard endpoint that implicitly creates a new one. Stays null in
// manual-entry mode, or when the selected client has no sumsub_applicant_id yet (KYB not completed).
let _dsSenderApplicantId = null;

// Direct-submit：选中后填充发送方 Applicant 基础字段（复用 /api/company-clients 数据，不新建接口）+
// 联动场景类型；钱包地址不再默认选第一个，而是拆成"资产/货币 → 网络 → 具体 Vault/地址"三级筛选，
// 选到最后一级才回填地址 + 交易信息里的币种/链（见 renderDsSenderWalletOptions()/
// onSelectDirectSubmitSenderWallet()）。
// Direct-submit: fills the sender Applicant's basic fields on selection (reuses /api/company-clients
// data, no new endpoint) and updates the scenario type accordingly; the wallet address is no longer
// defaulted to the first binding — instead it's a three-level filter cascade ("asset/currency ->
// network -> specific Vault/address"), only filling in the address + the transaction info section's
// currency/chain once the final level is picked (see renderDsSenderWalletOptions() /
// onSelectDirectSubmitSenderWallet()).
async function onSelectDirectSubmitSender() {
  const id = v('ds-sender-select');
  g('ds-sender-asset-select').innerHTML   = '<option value="">全部</option>';
  g('ds-sender-network-select').innerHTML = '<option value="">全部</option>';
  g('ds-sender-wallet-select').innerHTML  = '<option value="">— 请先选择发送方 —</option>';
  _dsSenderBindings = [];
  _dsSenderApplicantId = null;
  // 受益人地址簿下拉框始终跟随发送方联动刷新——换了发送方，之前那个客户关联的对手方选项
  // 就不再适用，必须重新按新客户过滤，不能沿用旧列表
  // The beneficiary directory dropdown always refreshes in lockstep with the sender — once the
  // sender changes, the previous client's associated counterparty options no longer apply and must
  // be re-filtered for the new client, not carried over from the old list
  await loadDsSenderCounterparties(id || null);
  checkDsCurrencyMismatch();
  if (!id) return;
  const client = _companyClients.find(c => String(c.id) === id);
  if (!client) return;

  _dsSenderApplicantId = client.sumsub_applicant_id || null;

  const [, cpType] = v('ds-scenario').split('_');
  g('ds-scenario').value = `company_${cpType}`;
  onScenarioChange();

  g('ds-app-uid').value         = client.external_user_id || '';
  g('ds-app-fullname').value    = client.company_info?.companyName || '';
  g('ds-app-fullname-en').value = client.company_info?.companyName || '';  // 登记记录未维护英文名，同公司名填充 / registration record has no separate English name, fills with the same company name
  g('ds-app-regnum').value      = client.company_info?.registrationNumber || '';
  g('ds-app-addrcountry').value = client.company_info?.country || '';

  try {
    _dsSenderBindings = await fetchClientVaultBindings(client);
    if (!_dsSenderBindings.length) { g('ds-sender-wallet-select').innerHTML = '<option value="">该客户尚未绑定任何钱包地址</option>'; return; }
    populateAssetNetworkFilterOptions('ds-sender-asset-select', 'ds-sender-network-select', _dsSenderBindings);
    renderDsSenderWalletOptions();
  } catch {
    g('ds-sender-wallet-select').innerHTML = '<option value="">加载失败</option>'; /* 静默失败，保留手动填写 / fail silently, leave manual entry available */
  }
}

// 按当前"资产/货币"+"网络"两个筛选下拉框的选择，重新计算候选钱包列表——不默认选中任何一项，
// 需要用户自己选到具体的 Vault/地址那一级才会触发回填（见 onSelectDirectSubmitSenderWallet()）
// Recomputes the candidate wallet list from the current "asset/currency" + "network" filter
// selections — nothing is selected by default; auto-fill only fires once the user picks all the way
// down to a specific Vault/address (see onSelectDirectSubmitSenderWallet())
function renderDsSenderWalletOptions() {
  renderVaultWalletOptions('ds-sender-wallet-select', 'ds-sender-asset-select', 'ds-sender-network-select', _dsSenderBindings);
}

function onSelectDirectSubmitSenderWallet() {
  const opt = g('ds-sender-wallet-select')?.selectedOptions?.[0];
  if (!opt || !opt.value) return;
  g('ds-app-wallet').value = opt.value;
  if (opt.dataset.asset)   g('ds-currency').value = opt.dataset.asset;
  if (opt.dataset.network) g('ds-chain').value    = opt.dataset.network;
  checkDsCurrencyMismatch();
}

// 入金检查 Step B：选中后填充发送方（对手方）钱包 + 币种/链——逻辑不变，保留原样
// Inbound check Step B: fills the sender (counterparty) wallet + currency/chain on selection —
// unchanged, kept as-is
function onSelectInboundCheckDirectory() {
  const id = v('ic-cpd-select');
  if (!id) return;
  const entry = _counterpartyDirectory.find(e => String(e.id) === id);
  if (!entry) return;
  g('ic-fromwallet').value = entry.wallet_address;
  if (entry.currency_code) g('ic-cur').value = entry.currency_code;
  if (entry.crypto_chain)  g('ic-c-chain').value = entry.crypto_chain;
}

// 入金检查 Step B：受益方（我方）钱包改为从本公司客户已绑定的 Vault/地址中选择，与出金
// Direct-submit 的发送方选择用的是同一套共用逻辑（fetchClientVaultBindings() 等，见该函数定义处
// 的说明）——选客户 → 资产/网络二级筛选 → 选中具体地址后回填 toWallet + 币种/链。
// Inbound check Step B: the beneficiary (our own) wallet is now selected from a company client's
// bound Vault/addresses, reusing the same shared logic as outbound Direct-submit's sender picker
// (fetchClientVaultBindings() etc., see the comment where it's defined) — pick a client -> two-level
// asset/network filter -> pick a specific address, filling in toWallet + currency/chain.
let _icBenefBindings = [];

async function onSelectInboundCheckBeneficiary() {
  const id = v('ic-benef-select');
  g('ic-benef-asset-select').innerHTML   = '<option value="">全部</option>';
  g('ic-benef-network-select').innerHTML = '<option value="">全部</option>';
  g('ic-benef-wallet-select').innerHTML  = '<option value="">— 请先选择受益方 —</option>';
  _icBenefBindings = [];
  if (!id) return;
  const client = _companyClients.find(c => String(c.id) === id);
  if (!client) return;

  // 同时回填 userId/受益方姓名——本公司客户即对应一个 Sumsub externalUserId + 已登记的公司名，
  // 选中受益方后没有理由还要求再手填一遍
  // Also backfills userId/beneficiary name — a company client corresponds to a Sumsub
  // externalUserId + a registered company name; once a beneficiary is selected there's no reason to
  // still require typing them again
  g('ic-uid').value   = client.external_user_id || '';
  g('ic-uname').value = client.company_info?.companyName || '';

  try {
    _icBenefBindings = await fetchClientVaultBindings(client);
    if (!_icBenefBindings.length) {
      g('ic-benef-wallet-select').innerHTML = '<option value="">该客户尚未绑定任何钱包地址（见「公司出金自动化」页的 Vault/Payment 绑定）</option>';
      return;
    }
    populateAssetNetworkFilterOptions('ic-benef-asset-select', 'ic-benef-network-select', _icBenefBindings);
    renderIcBenefWalletOptions();
  } catch {
    g('ic-benef-wallet-select').innerHTML = '<option value="">加载失败，请重试</option>';
  }
}

function renderIcBenefWalletOptions() {
  renderVaultWalletOptions('ic-benef-wallet-select', 'ic-benef-asset-select', 'ic-benef-network-select', _icBenefBindings);
}

function onSelectInboundCheckBeneficiaryWallet() {
  const opt = g('ic-benef-wallet-select')?.selectedOptions?.[0];
  if (!opt || !opt.value) return;
  g('ic-towallet').value = opt.value;
  if (opt.dataset.asset)   g('ic-cur').value    = opt.dataset.asset;
  if (opt.dataset.network) g('ic-c-chain').value = opt.dataset.network;
}

// ── TR记录（本项目处理/提交过的全部 Travel Rule 记录，4 张来源表分别查询/分页，不合并）──
// TR Records (every Travel Rule record this project has processed/submitted, queried/paginated
// separately per source table, never merged)
//
// 后台没有一张统一的总表，4 个查询各自独立：Fireblocks 交易记录（travel_rule_fireblocks_transactions，
// 走既有 GET /api/fireblocks/transactions）、直接提交记录（travel_rule_direct_submissions，走既有
// GET /api/tr/direct-submit/history）、本公司客户自动化事件（travel_rule_automation_events，走既有
// GET /api/company-clients/automation-events）、入金预检记录（travel_rule_incoming_requests，走既有
// GET /api/fireblocks/incoming-requests）。4 个接口原本只供各自页面的卡片使用，本次都加了 total
// 字段（向后兼容，不影响原有调用方）供这里翻页；每页固定 15 条。
//
// There is no single unified table on the backend, so the four queries are independent: Fireblocks
// transaction records (travel_rule_fireblocks_transactions, via the existing GET
// /api/fireblocks/transactions), direct-submission records (travel_rule_direct_submissions, via the
// existing GET /api/tr/direct-submit/history), company-client automation events
// (travel_rule_automation_events, via the existing GET /api/company-clients/automation-events), and
// inbound precheck records (travel_rule_incoming_requests, via the existing GET
// /api/fireblocks/incoming-requests). All four endpoints previously only served their own page's
// card; this change added a `total` field to each (backward compatible, existing callers unaffected)
// for pagination here. Fixed at 15 rows per page.
const TRR_PAGE_SIZE = 15;
let _trrFbPage = 1, _trrDsPage = 1, _trrAePage = 1, _trrIcPage = 1, _trrIccPage = 1;

function trrPager(idPrefix, total, page, loaderFnName) {
  const totalPages = Math.max(Math.ceil(total / TRR_PAGE_SIZE), 1);
  return `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-top:8px">
      <span style="color:#9ca3af;font-size:11px">共 ${total} 条，第 ${page}/${totalPages} 页</span>
      <div style="display:flex;gap:6px">
        <button type="button" class="btn g" style="font-size:11px;padding:3px 10px" ${page <= 1 ? 'disabled' : ''} onclick="${loaderFnName}(${page - 1})">‹ 上一页</button>
        <button type="button" class="btn g" style="font-size:11px;padding:3px 10px" ${page >= totalPages ? 'disabled' : ''} onclick="${loaderFnName}(${page + 1})">下一页 ›</button>
      </div>
    </div>`;
}

// ── 来源1：Fireblocks 交易记录 ──
async function loadTrrFb(page) {
  if (page) _trrFbPage = page;
  const params = new URLSearchParams();
  const direction = v('trr-fb-direction'), frozen = v('trr-fb-frozen'), workspaceId = v('trr-fb-workspace'),
        env = v('trr-fb-env'), q = v('trr-fb-q');
  if (direction)   params.set('direction', direction);
  if (frozen)      params.set('frozen', frozen);
  if (workspaceId) params.set('workspaceId', workspaceId);
  if (env)         params.set('env', env);
  if (q)           params.set('q', q);
  params.set('limit', TRR_PAGE_SIZE);
  params.set('offset', (_trrFbPage - 1) * TRR_PAGE_SIZE);

  g('trr-fb-list').innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">查询中...</div>';
  try {
    const d = await api(`/api/fireblocks/transactions?${params.toString()}`);
    if (!d.success) { g('trr-fb-list').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">查询失败：${d.error || '未知错误'}</div>`; return; }
    if (d.configured === false) { g('trr-fb-list').innerHTML = '<div style="color:#92400e;background:#fef3c7;border-radius:8px;font-size:13px;padding:12px;text-align:center">⚠️ 数据库未配置（DATABASE_URL）</div>'; return; }
    renderTrrFb(d.data || [], d.total || 0);
  } catch (e) { g('trr-fb-list').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">${e.message}</div>`; }
}

function renderTrrFb(list, total) {
  const el = g('trr-fb-list');
  if (!list.length) { el.innerHTML = `<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">${total ? '该页无数据' : '无匹配记录'}</div>`; return; }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px;min-width:900px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">时间</th><th style="padding:6px 4px">txnId</th><th style="padding:6px 4px">Workspace</th>
        <th style="padding:6px 4px">方向/动作</th><th style="padding:6px 4px">金额</th><th style="padding:6px 4px">钱包 from→to</th>
        <th style="padding:6px 4px">客户</th><th style="padding:6px 4px">TR 状态</th><th style="padding:6px 4px">冻结</th><th style="padding:6px 4px">Env</th>
      </tr></thead>
      <tbody>
        ${list.map(r => `
          <tr style="border-bottom:1px solid #f3f4f6">
            ${wrapCell(new Date(r.created_at).toLocaleString(), 'color:#9ca3af;white-space:nowrap')}
            ${wrapCell(r.txn_id || '-')}
            ${wrapCell(fbWorkspaceLabel(r.workspace_id))}
            ${wrapCell(`${r.direction === 'in' ? '🔽入金' : '🔼出金'} / ${r.action || '-'}`)}
            ${wrapCell(`${r.amount ?? '-'} ${r.currency_code || ''}`)}
            ${wrapCell(`${r.from_wallet || '-'} → ${r.to_wallet || '-'}`)}
            ${wrapCell(r.user_email || r.user_id || r.applicant_id || '-')}
            ${wrapCell(r.tr_status || '-')}
            ${wrapCell(r.frozen ? '🔒 已冻结' : '-', r.frozen ? 'color:#991b1b' : '')}
            ${wrapCell(r.env || '-')}
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    ${trrPager('trr-fb', total, _trrFbPage, 'loadTrrFb')}`;
}

// ── 来源2：直接提交记录 ──
async function loadTrrDs(page) {
  if (page) _trrDsPage = page;
  const params = new URLSearchParams();
  const scenario = v('trr-ds-scenario'), direction = v('trr-ds-direction'), env = v('trr-ds-env'),
        applicantExternalUserId = v('trr-ds-client'), success = v('trr-ds-success');
  if (scenario)                 params.set('scenario', scenario);
  if (direction)                params.set('direction', direction);
  if (env)                      params.set('env', env);
  if (applicantExternalUserId)  params.set('applicantExternalUserId', applicantExternalUserId);
  if (success)                  params.set('success', success);
  params.set('limit', TRR_PAGE_SIZE);
  params.set('offset', (_trrDsPage - 1) * TRR_PAGE_SIZE);

  g('trr-ds-list').innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">查询中...</div>';
  try {
    const d = await api(`/api/tr/direct-submit/history?${params.toString()}`);
    if (!d.success) { g('trr-ds-list').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">查询失败：${JSON.stringify(d.error) || '未知错误'}</div>`; return; }
    renderTrrDs(d.data?.items || [], d.data?.total || 0);
  } catch (e) { g('trr-ds-list').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">${e.message}</div>`; }
}

function renderTrrDs(list, total) {
  const el = g('trr-ds-list');
  if (!list.length) { el.innerHTML = `<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">${total ? '该页无数据' : '无匹配记录'}</div>`; return; }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px;min-width:900px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">时间</th><th style="padding:6px 4px">txnId</th><th style="padding:6px 4px">场景</th>
        <th style="padding:6px 4px">方向</th><th style="padding:6px 4px">发送方（客户）</th><th style="padding:6px 4px">受益人</th>
        <th style="padding:6px 4px">金额</th><th style="padding:6px 4px">Env</th><th style="padding:6px 4px">结果</th>
      </tr></thead>
      <tbody>
        ${list.map(r => `
          <tr style="border-bottom:1px solid #f3f4f6">
            ${wrapCell(new Date(r.created_at).toLocaleString(), 'color:#9ca3af;white-space:nowrap')}
            ${wrapCell(r.txn_id || '-')}
            ${wrapCell(r.scenario || '-')}
            ${wrapCell(r.direction === 'in' ? '🔽入金' : '🔼出金')}
            ${wrapCell(r.applicant_external_user_id || dashPartyLabelFallback(r.applicant_type, r.applicant_info) || '-')}
            ${wrapCell(dashPartyLabelFallback(r.counterparty_type, r.counterparty_info) || '-')}
            ${wrapCell(`${r.amount ?? '-'} ${r.currency_code || ''}`)}
            ${wrapCell(r.env || '-')}
            ${wrapCell(r.success ? '✅ 成功' : '❌ 失败', r.success ? 'color:#059669' : 'color:#991b1b')}
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    ${trrPager('trr-ds', total, _trrDsPage, 'loadTrrDs')}`;
}

/** 按 individual/company 类型从 applicant_info/counterparty_info JSON 里取展示用姓名，取不到就返回 null */
/** Resolves a display name from applicant_info/counterparty_info JSON by individual/company type; returns null when unavailable */
function dashPartyLabelFallback(type, info) {
  if (!info) return null;
  if (type === 'company') return info.fullName || info.fullNameEn || null;
  return [info.firstName, info.lastName].filter(Boolean).join(' ') || null;
}

// ── 来源2b：入金检查记录（手动入金，"入金检查"卡片 Step B）──
async function loadTrrIcCheck(page) {
  if (page) _trrIccPage = page;
  const params = new URLSearchParams();
  const env = v('trr-icc-env'), success = v('trr-icc-success'), beneficiaryExternalUserId = v('trr-icc-client');
  if (env)                        params.set('env', env);
  if (success)                    params.set('success', success);
  if (beneficiaryExternalUserId)  params.set('beneficiaryExternalUserId', beneficiaryExternalUserId);
  params.set('limit', TRR_PAGE_SIZE);
  params.set('offset', (_trrIccPage - 1) * TRR_PAGE_SIZE);

  g('trr-icc-list').innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">查询中...</div>';
  try {
    const d = await api(`/api/tr/txns/inbound/history?${params.toString()}`);
    if (!d.success) { g('trr-icc-list').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">查询失败：${JSON.stringify(d.error) || '未知错误'}</div>`; return; }
    renderTrrIcCheck(d.data?.items || [], d.data?.total || 0);
  } catch (e) { g('trr-icc-list').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">${e.message}</div>`; }
}

function renderTrrIcCheck(list, total) {
  const el = g('trr-icc-list');
  if (!list.length) { el.innerHTML = `<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">${total ? '该页无数据' : '无匹配记录'}</div>`; return; }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px;min-width:900px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">时间</th><th style="padding:6px 4px">txnId</th><th style="padding:6px 4px">受益方（客户）</th>
        <th style="padding:6px 4px">钱包 发送方→受益方</th><th style="padding:6px 4px">金额</th>
        <th style="padding:6px 4px">链上哈希 paymentTxnId</th><th style="padding:6px 4px">Env</th><th style="padding:6px 4px">结果</th>
      </tr></thead>
      <tbody>
        ${list.map(r => `
          <tr style="border-bottom:1px solid #f3f4f6">
            ${wrapCell(new Date(r.created_at).toLocaleString(), 'color:#9ca3af;white-space:nowrap')}
            ${wrapCell(r.txn_id || '-')}
            ${wrapCell(r.beneficiary_name ? `${r.beneficiary_name} <span style="color:#9ca3af">(${r.beneficiary_external_user_id})</span>` : (r.beneficiary_external_user_id || '-'))}
            ${wrapCell(`${r.from_wallet || '-'} → ${r.to_wallet || '-'}`)}
            ${wrapCell(`${r.amount ?? '-'} ${r.currency_code || ''}`)}
            ${wrapCell(r.payment_txn_id || '-')}
            ${wrapCell(r.env || '-')}
            ${wrapCell(r.success ? '✅ 成功' : '❌ 失败', r.success ? 'color:#059669' : 'color:#991b1b')}
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    ${trrPager('trr-icc', total, _trrIccPage, 'loadTrrIcCheck')}`;
}

// ── 来源3：本公司客户出金自动化事件 ──
async function loadTrrAe(page) {
  if (page) _trrAePage = page;
  const params = new URLSearchParams();
  const matchStatus = v('trr-ae-matchstatus'), trOutcome = v('trr-ae-troutcome'),
        companyClientId = v('trr-ae-client'), workspaceId = v('trr-ae-workspace');
  if (matchStatus)     params.set('matchStatus', matchStatus);
  if (trOutcome)        params.set('trOutcome', trOutcome);
  if (companyClientId) params.set('companyClientId', companyClientId);
  if (workspaceId)      params.set('workspaceId', workspaceId);
  params.set('limit', TRR_PAGE_SIZE);
  params.set('offset', (_trrAePage - 1) * TRR_PAGE_SIZE);

  g('trr-ae-list').innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">查询中...</div>';
  try {
    const d = await api(`/api/company-clients/automation-events?${params.toString()}`);
    if (!d.success) { g('trr-ae-list').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">查询失败：${JSON.stringify(d.error) || '未知错误'}</div>`; return; }
    renderTrrAe(d.data || [], d.total || 0);
  } catch (e) { g('trr-ae-list').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">${e.message}</div>`; }
}

function renderTrrAe(list, total) {
  const el = g('trr-ae-list');
  if (!list.length) { el.innerHTML = `<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">${total ? '该页无数据' : '无匹配记录'}</div>`; return; }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px;min-width:950px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">时间</th><th style="padding:6px 4px">客户</th><th style="padding:6px 4px">Workspace</th>
        <th style="padding:6px 4px">fbTxnId</th><th style="padding:6px 4px">钱包 from→to</th><th style="padding:6px 4px">金额</th>
        <th style="padding:6px 4px">匹配状态</th><th style="padding:6px 4px">TR 结果</th><th style="padding:6px 4px">通知邮件</th>
      </tr></thead>
      <tbody>
        ${list.map(r => `
          <tr style="border-bottom:1px solid #f3f4f6">
            ${wrapCell(new Date(r.created_at).toLocaleString(), 'color:#9ca3af;white-space:nowrap')}
            ${wrapCell(r.company_client_name ? `${r.company_client_name} <span style="color:#9ca3af">#${r.company_client_id}</span>` : (r.company_client_id ? `#${r.company_client_id}` : '-'))}
            ${wrapCell(fbWorkspaceLabel(r.workspace_id))}
            ${wrapCell(r.fb_txn_id || '-')}
            ${wrapCell(`${r.from_wallet || '-'} → ${r.to_wallet || '-'}`)}
            ${wrapCell(`${r.amount ?? '-'} ${r.currency_code || ''}`)}
            ${wrapCell(r.match_status || '-')}
            ${wrapCell(r.tr_outcome || '-', r.tr_outcome === 'approved' ? 'color:#059669' : r.tr_outcome === 'rejected' ? 'color:#991b1b' : '')}
            ${wrapCell(r.email_sent ? `✅ ${r.email_to || ''}` : '-')}
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    ${trrPager('trr-ae', total, _trrAePage, 'loadTrrAe')}`;
}

// ── 来源4：入金预检记录 ──
async function loadTrrIc(page) {
  if (page) _trrIcPage = page;
  const params = new URLSearchParams();
  const ownershipStatus = v('trr-ic-ownership'), trStatus = v('trr-ic-trstatus'),
        workspaceId = v('trr-ic-workspace'), env = v('trr-ic-env'), q = v('trr-ic-q');
  if (ownershipStatus) params.set('ownershipStatus', ownershipStatus);
  if (trStatus)         params.set('trStatus', trStatus);
  if (workspaceId)      params.set('workspaceId', workspaceId);
  if (env)              params.set('env', env);
  if (q)                params.set('q', q);
  params.set('limit', TRR_PAGE_SIZE);
  params.set('offset', (_trrIcPage - 1) * TRR_PAGE_SIZE);

  g('trr-ic-list').innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">查询中...</div>';
  try {
    const d = await api(`/api/fireblocks/incoming-requests?${params.toString()}`);
    if (!d.success) { g('trr-ic-list').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">查询失败：${d.error || '未知错误'}</div>`; return; }
    if (d.configured === false) { g('trr-ic-list').innerHTML = '<div style="color:#92400e;background:#fef3c7;border-radius:8px;font-size:13px;padding:12px;text-align:center">⚠️ 数据库未配置（DATABASE_URL）</div>'; return; }
    renderTrrIc(d.data || [], d.total || 0);
  } catch (e) { g('trr-ic-list').innerHTML = `<div style="color:#991b1b;font-size:13px;padding:12px;text-align:center">${e.message}</div>`; }
}

function renderTrrIc(list, total) {
  const el = g('trr-ic-list');
  if (!list.length) { el.innerHTML = `<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">${total ? '该页无数据' : '无匹配记录'}</div>`; return; }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px;min-width:900px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">时间</th><th style="padding:6px 4px">kytTxnId</th><th style="padding:6px 4px">Workspace</th>
        <th style="padding:6px 4px">钱包 发送方→我方</th><th style="padding:6px 4px">客户 applicantId</th>
        <th style="padding:6px 4px">归属权状态</th><th style="padding:6px 4px">TR 状态</th><th style="padding:6px 4px">Env</th>
      </tr></thead>
      <tbody>
        ${list.map(r => `
          <tr style="border-bottom:1px solid #f3f4f6">
            ${wrapCell(new Date(r.created_at).toLocaleString(), 'color:#9ca3af;white-space:nowrap')}
            ${wrapCell(r.kyt_txn_id || '-')}
            ${wrapCell(fbWorkspaceLabel(r.workspace_id))}
            ${wrapCell(`${r.origin_wallet || '-'} → ${r.destination_wallet || '-'}`)}
            ${wrapCell(r.applicant_id || '-')}
            ${wrapCell(r.ownership_status || '-', r.ownership_status === 'pending_manual' ? 'color:#92400e' : '')}
            ${wrapCell(r.tr_status || '-')}
            ${wrapCell(r.env || '-')}
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    ${trrPager('trr-ic', total, _trrIcPage, 'loadTrrIc')}`;
}

// ── 启动 ─────────────────────────────────────────────
// Startup
window.onload = async () => {
  await loadMeta();
  restoreCredentialSelection();
  readUrlParams();
  restoreActiveTab();
  // 首次访问（无 localStorage 记录、URL 也不带深链参数）时 readUrlParams()/restoreActiveTab() 都不会
  // 调用 tab()，默认激活的出金页是 HTML 里静态写死的 class="on"——面包屑这时还是空的，这里补一次初始化
  // On a first-ever visit (no localStorage record, no deep-link URL params), neither
  // readUrlParams() nor restoreActiveTab() calls tab() — the default active Outbound page is just a
  // static class="on" in the HTML, so the breadcrumb would still be empty; this backfills it once
  if (!g('nav-breadcrumb').innerHTML) {
    const activeBtn = document.querySelector('nav button.on');
    if (activeBtn) updateNavBreadcrumb(activeBtn, activeBtn.closest('.nav-group'));
  }
  health();
  setWebhookUrl();
  // 必须等 workspace 列表先加载完（填充 _fbWorkspaces）再加载下面这几个会把 workspace_id
  // 显示成备注名的列表，否则会有一瞬间显示原始 ID、workspace 列表加载完也不会自动重新渲染
  // Must wait for the workspace list to finish loading (populating _fbWorkspaces) before loading
  // the lists below that display workspace_id as its label — otherwise there's a brief flash of
  // the raw ID, and it won't automatically re-render once the workspace list finishes loading
  await refreshFbWorkspaces();
  loadFbManualTxIdOptions();
  loadFbVaultAddresses();
  loadFbIncomingRequests();
  loadCompanyClients();
  loadCompanyAutomationEvents();
  loadCounterpartyDirectory();
  loadMailSettings();
  loadLevelSettings();
};
