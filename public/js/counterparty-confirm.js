// 对手方确认页（免登录，凭链接里的 token）。独立于其它页面脚本；所有服务端返回的文本都用 textContent/value
// 写入页面，不经过 innerHTML。
// Counterparty confirm page (login-free, by the token in the link). Independent of the other page
// scripts; every server-returned string is written via textContent/value, never innerHTML.

const $ = id => document.getElementById(id);
const token = new URLSearchParams(location.search).get('token') || '';
let conflict = null; // 冲突视图（有冲突待决时才有值）/ the conflict view (set only while a conflict awaits a decision)

function showStatus(text, type, withActions = false) {
  const el = $('status');
  el.style.display = '';
  el.className = `card msg ${type}`;
  el.textContent = text;
  $('form-area').style.display = 'none';
  $('done-actions').style.display = withActions ? '' : 'none';
}

// 浏览器只允许关闭"由脚本打开"的窗口；从邮件点进来的标签页通常关不掉，此时提示用户自己关
// Browsers only let a script close a window that a script opened; a tab opened from an email link usually
// can't be closed this way, so the user is told to close it themselves
function closeWindow() {
  window.close();
  setTimeout(() => { $('close-note').style.display = ''; }, 300);
}

function onType() {
  const company = document.querySelector('input[name="type"]:checked').value === 'company';
  $('ind').style.display = company ? 'none' : '';
  $('com').style.display = company ? '' : 'none';
}

function fill(view) {
  $('v-wallet').value = view.walletAddress || '';
  $('v-name').value = view.walletName || '-';
  $('v-asset').value = [view.currencyCode, view.cryptoChain].filter(Boolean).join(' · ') || '-';
  document.querySelector(`input[name="type"][value="${view.counterpartyType}"]`).checked = true;
  onType();
  $('f-first').value = view.firstName; $('f-last').value = view.lastName;
  $('f-first-en').value = view.firstNameEn; $('f-last-en').value = view.lastNameEn;
  $('f-full').value = view.fullName; $('f-full-en').value = view.fullNameEn;
  $('f-ceo-first').value = view.ceoFirstName; $('f-ceo-last').value = view.ceoLastName;
  $('f-ceo-first-en').value = view.ceoFirstNameEn; $('f-ceo-last-en').value = view.ceoLastNameEn;
  $('f-vasp').value = view.vaspInternalId; $('f-external-user-id').value = view.externalUserId;
  $('f-email').value = view.clientNotifyEmail;

  // 「关联本公司客户」：服务端只给出该条目可选的客户（id + 名称）；没有可选项时整行不显示、也不提交该字段
  // "Linked company client": the server only offers the clients selectable for this entry (id + name); with
  // no options the whole row is hidden and the field is not submitted
  const clients = view.companyClients || [];
  const sel = $('f-client');
  sel.textContent = '';
  const none = document.createElement('option');
  none.value = ''; none.textContent = '— Not linked to a company client —';
  sel.appendChild(none);
  for (const c of clients) {
    const o = document.createElement('option');
    o.value = String(c.id); o.textContent = c.name;
    sel.appendChild(o);
  }
  sel.value = view.companyClientId ? String(view.companyClientId) : '';
  $('client-row').style.display = clients.length ? '' : 'none';

  // 冲突：同地址同资产已有不同信息。左边「现有」右边「最新」，客户先二选一；选「使用最新」才展开可编辑的表单
  // Conflict: the same address + asset already has different details. "Existing" on the left, "latest" on the
  // right; the client picks one first, and only "use the latest" reveals the editable form
  conflict = view.conflict || null;
  $('conflict-card').style.display = conflict ? '' : 'none';
  if (conflict) {
    renderFacts($('cmp-existing'), conflict);
    renderFacts($('cmp-latest'), {
      counterpartyType: view.counterpartyType, firstName: view.firstName, lastName: view.lastName,
      fullName: view.fullName, fullNameEn: view.fullNameEn, ceoFirstName: view.ceoFirstName, ceoLastName: view.ceoLastName,
      vaspInternalId: '', externalUserId: '', clientNotifyEmail: '',
    }, true);
  }
  onDecision();
}

// 把一份身份信息渲染成「标签: 值」列表；值全部用 textContent 写入，不经过 innerHTML
// Renders one set of identity details as a label/value list; every value goes in via textContent, never innerHTML
function renderFacts(dl, f, latest) {
  dl.textContent = '';
  const company = f.counterpartyType === 'company';
  const name = company ? f.fullName : [f.firstName, f.lastName].filter(Boolean).join(' ');
  const ceo = [f.ceoFirstName, f.ceoLastName].filter(Boolean).join(' ');
  const rows = [
    ['Type', company ? 'Company' : 'Individual'],
    [company ? 'Company name' : 'Name', name || '—'],
    company && f.fullNameEn ? ['English name', f.fullNameEn] : null,
    company && ceo ? ['CEO', ceo] : null,
    !latest && f.vaspInternalId ? ['VASP ID', f.vaspInternalId] : null,
    !latest && f.externalUserId ? ['External user ID', f.externalUserId] : null,
    !latest ? ['Notification email', f.clientNotifyEmail || '—'] : null,
  ].filter(Boolean);
  for (const [k, v] of rows) {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    dl.appendChild(dt); dl.appendChild(dd);
  }
}

// 取单选框的值：'overwrite' = 使用最新信息，'keep' = 保留现有信息（'overwrite' 是历史遗留的名字，不再有「覆盖」的含义，
// 没改名是因为部署时已打开着本页的客户提交的仍是这个值；见后端 resolveDecision）
// Returns the radio value: 'overwrite' = use the latest information, 'keep' = keep the existing information ('overwrite'
// is a legacy name that no longer means "overwrite" — not renamed because a client who already has this page open at
// deploy time still submits it; see resolveDecision on the backend)
function chosenDecision() {
  const r = document.querySelector('input[name="decision"]:checked');
  return r ? r.value : '';
}

// 冲突时：只有选了「使用最新信息」才显示可编辑表单；选「保留现有」或还没选都先收起
// On a conflict: the editable form is shown only after choosing "use the latest information"; hidden while
// "keep existing" is chosen or nothing is chosen yet
function onDecision() {
  const d = chosenDecision();
  $('owner-card').style.display = (!conflict || d === 'overwrite') ? '' : 'none';
  // 提交按钮不在表单卡片里（选「保留现有」时表单卡片是收起的），按钮文案跟随当前选择
  // The submit button lives outside the form card (which is collapsed while "keep existing" is chosen); its
  // label follows the current choice
  $('submit-btn').textContent = conflict && d === 'keep' ? 'Confirm — keep the existing information'
    : conflict && d === 'overwrite' ? 'Confirm — use the latest information' : 'Confirm';
  $('err').style.display = 'none';
}

async function load() {
  if (!token) { showStatus('This link is not valid.', 'er'); return; }
  try {
    const r = await fetch(`/api/public/counterparty-confirm?token=${encodeURIComponent(token)}`);
    const d = await r.json();
    if (!d.success) { showStatus(d.error || 'This link is not valid.', d.state === 'submitted' ? 'ok' : 'er', d.state === 'submitted'); return; }
    fill(d.data);
    $('form-area').style.display = 'grid';
  } catch {
    showStatus('Could not load this page. Please try again later.', 'er');
  }
}

async function submitForm() {
  const err = $('err');
  err.style.display = 'none';
  const btn = $('submit-btn');
  btn.disabled = true;
  const v = id => $(id).value.trim();
  const decision = chosenDecision();
  if (conflict && !decision) {
    err.textContent = 'Please choose whether to use the latest information or keep the existing information.';
    err.style.display = '';
    btn.disabled = false;
    $('conflict-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  // 选「保留现有」不需要任何资料，只发决定
  // "Keep existing" needs no details — only the decision is sent
  const body = conflict && decision === 'keep' ? { token, decision } : {
    token,
    counterpartyType: document.querySelector('input[name="type"]:checked').value,
    firstName: v('f-first'), lastName: v('f-last'), firstNameEn: v('f-first-en'), lastNameEn: v('f-last-en'),
    fullName: v('f-full'), fullNameEn: v('f-full-en'),
    ceoFirstName: v('f-ceo-first'), ceoLastName: v('f-ceo-last'), ceoFirstNameEn: v('f-ceo-first-en'), ceoLastNameEn: v('f-ceo-last-en'),
    vaspInternalId: v('f-vasp'), externalUserId: v('f-external-user-id'),
    clientNotifyEmail: v('f-email'),
  };
  if (body.decision === undefined && conflict) body.decision = decision;
  if (!(conflict && decision === 'keep') && $('client-row').style.display !== 'none') body.companyClientId = $('f-client').value;
  try {
    const r = await fetch('/api/public/counterparty-confirm', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const d = await r.json();
    if (d.success) { const done = {
        // outcome 由后端返回：replaced = 选了「使用最新」（新记录生效、旧记录舍弃；曾叫 overwritten），kept = 选了「保留现有」
        // outcome comes from the backend: replaced = "use the latest" (new record in force, old one retired; formerly "overwritten"), kept = "keep existing"
        replaced: 'Thank you — the latest information is now in use and the previous record has been retired.',
        kept: 'Thank you — the existing information has been kept.',
      };
      showStatus(done[d.outcome] || 'Thank you — this wallet has been confirmed.', 'ok', true); return; }
    if (d.state === 'validation') { err.textContent = d.error; err.style.display = ''; btn.disabled = false; return; }
    showStatus(d.error || 'Something went wrong. Please try again later.', d.state === 'submitted' ? 'ok' : 'er', d.state === 'submitted');
  } catch {
    err.textContent = 'Could not submit. Please try again.';
    err.style.display = '';
    btn.disabled = false;
  }
}

load();
