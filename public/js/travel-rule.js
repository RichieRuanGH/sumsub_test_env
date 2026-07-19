// ── 工具 ─────────────────────────────────────────────
// Utilities

async function api(path, method='GET', body=null) {
  const opt = { method, headers: { 'Content-Type':'application/json' } };
  if (body) opt.body = JSON.stringify(body);
  const r = await fetch(path, opt);
  return r.json();
}

function show(id, data, type='ok') {
  const el = g(id);
  el.className = `res show ${type}`;
  el.innerHTML = `<pre>${JSON.stringify(data, null, 2)}</pre>`;
}

function addEv(tlId, text, color='b') {
  const c = g(tlId);
  if (c.children.length === 1 && c.children[0].querySelector('.dot.x')) c.innerHTML = '';
  const t = new Date().toLocaleTimeString();
  c.innerHTML += `<div class="tli"><span class="dot ${color}"></span><div><div>${text}</div><div class="tltime">${t}</div></div></div>`;
  c.scrollTop = c.scrollHeight;
}

// ── Tabs ─────────────────────────────────────────────
function tab(name, btn) {
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('on'));
  document.querySelectorAll('nav button').forEach(b => b.classList.remove('on'));
  g('p-' + name).classList.add('on');
  btn.classList.add('on');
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

function renderEnvBar() {
  const el = g('env-options-bar');
  el.innerHTML = (META.environments || []).map(e => `
    <button type="button" class="env-pill ${e.key === currentEnv ? 'active ' + e.key : ''}" onclick="selectEnv('${e.key}')">
      ${e.key === 'production' ? '🔴' : '🧪'} ${e.label}${e.configured ? '' : ' ⚠️未配置'}
    </button>
  `).join('');
  updateEnvBadge();
}

function selectEnv(key) {
  currentEnv = key;
  renderEnvBar();
  loadApplicantOptions('out');
  loadApplicantOptions('in');
  loadDirectSubmitHistory();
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

// ── 备选：直接提交完整 Travel Rule 记录（跳过 SDK） ──────
// Alternative: directly submit a complete Travel Rule record (skips the SDK)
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
    applicantType: appType,
    applicantExternalUserId: v('ds-app-uid'),
    applicantWallet: v('ds-app-wallet'),
    applicantFirstName: v('ds-app-fname'), applicantLastName: v('ds-app-lname'),
    applicantFirstNameEn: v('ds-app-fname-en') || undefined, applicantLastNameEn: v('ds-app-lname-en') || undefined,
    applicantFullName: v('ds-app-fullname'), applicantFullNameEn: v('ds-app-fullname-en') || undefined,
    counterpartyType: cpType,
    counterpartyWallet: v('ds-cp-wallet'),
    counterpartyFirstName: v('ds-cp-fname'), counterpartyLastName: v('ds-cp-lname'),
    counterpartyFirstNameEn: v('ds-cp-fname-en') || undefined, counterpartyLastNameEn: v('ds-cp-lname-en') || undefined,
    counterpartyFullName: v('ds-cp-fullname'), counterpartyFullNameEn: v('ds-cp-fullname-en') || undefined,
    counterpartyMemo: v('ds-cp-memo') || undefined,
    counterpartyVaspInternalId: v('ds-cp-vasp') || undefined,
    counterpartyPaymentMethodType: v('ds-cp-pmtype') || undefined,
    amount: v('ds-amount'), currencyCode: v('ds-currency'),
    cryptoChain: v('ds-chain') || undefined, contractAddress: v('ds-contract') || undefined,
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
    }
  } catch(e) { show('ds-res', {error:e.message}, 'er'); }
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

  g('ds-cp-wallet').value       = counterparty.paymentMethod?.accountId || '';
  g('ds-cp-fname').value        = counterparty.firstName || '';
  g('ds-cp-lname').value        = counterparty.lastName || '';
  g('ds-cp-fname-en').value     = counterparty.firstNameEn || '';
  g('ds-cp-lname-en').value     = counterparty.lastNameEn || '';
  g('ds-cp-fullname').value     = counterparty.fullName || '';
  g('ds-cp-fullname-en').value  = counterparty.fullNameEn || '';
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
  let path = `/api/tr/txns?limit=${lim}&offset=${off}&env=${currentEnv}`;
  if (dir)    path += `&direction=${dir}`;
  if (wallet) path += `&wallet=${encodeURIComponent(wallet)}`;
  try { show('q-list', await api(path)); }
  catch(e) { show('q-list', {error:e.message}, 'er'); }
}

async function queryDetail() {
  const tid = v('q-tid');
  if (!tid) { alert('请输入 txnId'); return; }
  try { show('q-detail', await api(`/api/tr/txns/${encodeURIComponent(tid)}?env=${currentEnv}`)); }
  catch(e) { show('q-detail', {error:e.message}, 'er'); }
}

async function queryStatus() {
  const tid = v('q-tid');
  if (!tid) { alert('请输入 txnId'); return; }
  try { show('q-detail', await api(`/api/tr/txns/${encodeURIComponent(tid)}/status?env=${currentEnv}`)); }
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
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/cancel?env=${currentEnv}`, 'POST');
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
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/hash`, 'PATCH', { paymentTxnId: hash, env: currentEnv });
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
    if (newest === fbLastSeen && _fbEvents.length === (d.data?.length || 0)) return;
    fbLastSeen = newest;
    _fbEvents  = d.data || [];
    renderFbEvents(_fbEvents);
  } catch {}
}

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
      </div>
      <div style="display:flex;align-items:center;gap:10px;padding-top:8px;border-top:1px solid #f0f0f0;flex-wrap:wrap">
        <div style="flex:1;min-width:180px">📧 ${emailStatus}</div>
        ${loadBtn}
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
    tab('in', document.querySelectorAll('nav button')[1]);
    if (ti.txnId)  g('i-btid').value = ti.txnId;
    if (ti.userId) g('i-uid').value  = ti.userId;
    addEv('i-tl', `📋 已从 FB 事件加载（入金），请填写 beneficiaryTxnId 后获取 Token`, 'b');
  } else {
    tab('out', document.querySelector('nav button'));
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
    tab('in', document.querySelectorAll('nav button')[1]);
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

// ── 启动 ─────────────────────────────────────────────
// Startup
window.onload = async () => {
  await loadMeta();
  readUrlParams();
  health();
  setWebhookUrl();
};
