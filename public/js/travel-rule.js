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
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/status?env=${currentEnv}`);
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
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/${reviewAnswer === 'GREEN' ? 'approve' : 'reject'}?env=${currentEnv}`, 'POST');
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
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/websdk-link?env=${currentEnv}`, 'POST');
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
    const d = await api(`/api/tr/txns/${encodeURIComponent(tid)}/status-history?env=${currentEnv}`);
    const items = d.success ? (d.data?.items || []) : [];
    if (!items.length) {
      box.innerHTML = '<div class="tli"><span class="dot x"></span><span style="color:#9ca3af">暂无状态记录</span></div>';
      return;
    }
    box.innerHTML = items.map(it => {
      const dotClass = it.review_answer === 'GREEN' ? 'g' : it.review_answer === 'RED' ? 'r'
                      : it.event_type === 'websdk_link' ? 'y' : 'b';
      const label = TR_STATUS_EVENT_LABELS[it.event_type] || it.event_type;
      const detail = [it.webhook_type, it.review_status, it.review_answer].filter(Boolean).join(' · ');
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

// ── Fireblocks Workspace 管理 ─────────────────────────
// Fireblocks workspace management
let _fbKnownWorkspaceIds = new Set();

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
    _fbKnownWorkspaceIds = new Set((d.data || []).map(w => w.id));
    renderFbWorkspaceList(d.data || []);
    fillWorkspaceSelect('fb-manual-ws', d.data || [], '自动（按事件记录 / 默认凭证）');
    fillWorkspaceSelect('fbq-workspace', d.data || [], '全部');
    fillWorkspaceSelect('fb-vault-ws', d.data || [], '默认单 Workspace 凭证');
    fillWorkspaceSelect('fb-whitelist-ws', d.data || [], '默认单 Workspace 凭证');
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
          </tr>`).join('')}
      </tbody>
    </table>`;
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
    show('fb-ws-res', d, d.success ? 'ok' : 'er');
    if (d.success) {
      g('fb-ws-id').value = ''; g('fb-ws-label').value = ''; g('fb-ws-apikey').value = ''; g('fb-ws-secretfile').value = '';
      await refreshFbWorkspaces();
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
    if (d.success) await loadFbVaultAddresses();
  } catch (e) { show('fb-vault-sync-res', { error: e.message }, 'er'); }
}

async function loadFbVaultAddresses() {
  try {
    const d = await api('/api/fireblocks/vault-addresses');
    if (!d.success) return;
    renderFbVaultAddresses(d.data || []);
  } catch {}
}

function renderFbVaultAddresses(list) {
  const el = g('fb-vault-list');
  if (!list.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">尚未缓存任何地址，请先同步</div>';
    return;
  }
  el.innerHTML = `
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">地址</th><th style="padding:6px 4px">资产</th>
        <th style="padding:6px 4px">Vault 账户</th><th style="padding:6px 4px">Workspace</th><th style="padding:6px 4px">同步时间</th>
      </tr></thead>
      <tbody>
        ${list.map(a => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px"><code style="font-size:11px;word-break:break-all">${a.address}</code></td>
            <td style="padding:6px 4px">${a.asset_id || '-'}</td>
            <td style="padding:6px 4px">${a.vault_account_name || a.vault_account_id || '-'}</td>
            <td style="padding:6px 4px"><code style="font-size:10px">${a.workspace_id || '(默认)'}</code></td>
            <td style="padding:6px 4px;color:#9ca3af">${new Date(a.synced_at).toLocaleString()}</td>
          </tr>`).join('')}
      </tbody>
    </table>
    <div style="color:#9ca3af;font-size:11px;margin-top:8px">共 ${list.length} 个地址</div>`;
}

// ── 白名单地址缓存（External/Internal Wallet 地址解析依据） ──────────
// Whitelist address cache (basis for resolving External/Internal Wallet addresses)
async function syncFbWhitelistAddresses() {
  const workspaceId = v('fb-whitelist-ws');
  show('fb-whitelist-sync-res', { status: '同步中...' }, 'info');
  try {
    const d = await api('/api/fireblocks/whitelist-addresses/sync', 'POST', { workspaceId: workspaceId || undefined });
    show('fb-whitelist-sync-res', d, d.success ? 'ok' : 'er');
    if (d.success) await loadFbWhitelistAddresses();
  } catch (e) { show('fb-whitelist-sync-res', { error: e.message }, 'er'); }
}

async function loadFbWhitelistAddresses() {
  try {
    const d = await api('/api/fireblocks/whitelist-addresses');
    if (!d.success) return;
    renderFbWhitelistAddresses(d.data || []);
  } catch {}
}

function renderFbWhitelistAddresses(list) {
  const el = g('fb-whitelist-list');
  if (!list.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">尚未缓存任何白名单地址，请先同步</div>';
    return;
  }
  el.innerHTML = `
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">地址</th><th style="padding:6px 4px">资产</th><th style="padding:6px 4px">类型</th>
        <th style="padding:6px 4px">钱包名 / ID</th><th style="padding:6px 4px">Workspace</th><th style="padding:6px 4px">同步时间</th>
      </tr></thead>
      <tbody>
        ${list.map(a => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px"><code style="font-size:11px;word-break:break-all">${a.address}</code>${a.tag ? ` <span style="color:#9ca3af">tag:${a.tag}</span>` : ''}</td>
            <td style="padding:6px 4px">${a.asset_id || '-'}</td>
            <td style="padding:6px 4px">${a.wallet_type === 'EXTERNAL_WALLET' ? 'External' : 'Internal'}</td>
            <td style="padding:6px 4px">${a.wallet_name || a.wallet_id || '-'}</td>
            <td style="padding:6px 4px"><code style="font-size:10px">${a.workspace_id || '(默认)'}</code></td>
            <td style="padding:6px 4px;color:#9ca3af">${new Date(a.synced_at).toLocaleString()}</td>
          </tr>`).join('')}
      </tbody>
    </table>
    <div style="color:#9ca3af;font-size:11px;margin-top:8px">共 ${list.length} 个地址</div>`;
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
async function fbManualQuery() {
  const txId = v('fb-manual-txid');
  const workspaceId = v('fb-manual-ws');
  if (!txId) { alert('请填写 Fireblocks 交易 ID'); return; }
  try {
    const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
    const d = await api(`/api/fireblocks/transaction/${encodeURIComponent(txId)}${qs}`);
    show('fb-manual-res', d, d.success ? 'ok' : 'er');
  } catch (e) { show('fb-manual-res', { error: e.message }, 'er'); }
}

async function fbManualFreeze() {
  const txId = v('fb-manual-txid');
  const workspaceId = v('fb-manual-ws');
  if (!txId) { alert('请填写 Fireblocks 交易 ID'); return; }
  if (!confirm(`确认冻结交易 ${txId}${workspaceId ? `（workspace: ${workspaceId}）` : ''} ？`)) return;
  try {
    const d = await api('/api/fireblocks/freeze', 'POST', { fbTxnId: txId, workspaceId: workspaceId || undefined });
    show('fb-manual-res', d, d.success ? 'ok' : 'er');
    if (d.success) pollFbWebhooks();
  } catch (e) { show('fb-manual-res', { error: e.message }, 'er'); }
}

async function fbManualUnfreeze() {
  const txId = v('fb-manual-txid');
  const workspaceId = v('fb-manual-ws');
  if (!txId) { alert('请填写 Fireblocks 交易 ID'); return; }
  if (!confirm(`确认解冻交易 ${txId}${workspaceId ? `（workspace: ${workspaceId}）` : ''} ？`)) return;
  try {
    const d = await api('/api/fireblocks/unfreeze', 'POST', { fbTxnId: txId, workspaceId: workspaceId || undefined });
    show('fb-manual-res', d, d.success ? 'ok' : 'er');
    if (d.success) pollFbWebhooks();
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

    // 把该事件记录的 workspaceId 一并回填到手工操作卡片的下拉框（若该 workspace 尚未配置，select 里没有匹配项，回填会静默失败，不影响操作——后端仍会按事件记录自动解析）
    // Also back-fill the event's workspaceId into the manual-ops card's dropdown (if that workspace
    // isn't configured yet, there's no matching option and the assignment silently no-ops — doesn't
    // block the action, since the backend still auto-resolves it from the event record)
    const wsPrefill = `g('fb-manual-ws').value=${JSON.stringify(ev.workspaceId || '')};`;
    const freezeBtn = ti.txnId
      ? `<button class="btn g" style="font-size:12px;padding:5px 12px" onclick="g('fb-manual-txid').value=${JSON.stringify(ti.txnId)};${wsPrefill}fbManualFreeze()">🔒 冻结</button>
         <button class="btn g" style="font-size:12px;padding:5px 12px" onclick="g('fb-manual-txid').value=${JSON.stringify(ti.txnId)};${wsPrefill}fbManualUnfreeze()">🔓 解冻</button>`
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
        <th style="padding:6px 8px">TR 状态</th><th style="padding:6px 8px">冻结</th>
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
    paymentTxnId: v('ic-c-paytx') || undefined,
  };
  if (!body.userId || !body.toWallet || !body.fromWallet || !body.amount || !body.currencyCode) {
    alert('请完整填写 userId、我方钱包、发送方钱包、金额、币种');
    return;
  }
  show('ic-create-res', { status: '提交中...' }, 'info');
  try {
    const d = await api('/api/tr/txns/inbound', 'POST', body);
    show('ic-create-res', d, d.success ? 'ok' : 'er');
  } catch (e) { show('ic-create-res', { error: e.message }, 'er'); }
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
    fillCompanyClientSelect('wl-client', _companyClients, '— 请选择 —');
  } catch {}
}

function fillCompanyClientSelect(selectId, list, placeholder) {
  const sel = g(selectId);
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = `<option value="">${placeholder}</option>`
    + list.map(c => `<option value="${c.id}">#${c.id} ${c.company_info?.fullName || c.external_user_id}（${c.status}/${c.kyb_status}）</option>`).join('');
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

function renderCompanyClientList(list) {
  const el = g('cc-list');
  if (!list.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">尚未登记任何公司客户</div>';
    return;
  }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">ID</th><th style="padding:6px 4px">公司名 / externalUserId</th>
        <th style="padding:6px 4px">Workspace</th><th style="padding:6px 4px">applicantId</th>
        <th style="padding:6px 4px">状态</th><th style="padding:6px 4px">KYB</th>
        <th style="padding:6px 4px">通知邮箱</th><th style="padding:6px 4px"></th>
      </tr></thead>
      <tbody>
        ${list.map(c => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px">${c.id}</td>
            <td style="padding:6px 4px">${c.company_info?.fullName || '-'}<br/><span style="color:#9ca3af;font-size:11px">${c.external_user_id}</span></td>
            <td style="padding:6px 4px"><code style="font-size:11px">${c.fireblocks_workspace_id}</code></td>
            <td style="padding:6px 4px"><code style="font-size:11px">${c.sumsub_applicant_id || '-'}</code></td>
            <td style="padding:6px 4px">${_ccStatusBadge(c.status)}</td>
            <td style="padding:6px 4px">${_ccKybBadge(c.kyb_status)}</td>
            <td style="padding:6px 4px">${c.notify_email || '-'}</td>
            <td style="padding:6px 4px">${c.sumsub_applicant_id ? `<button class="btn g" style="font-size:11px;padding:3px 10px" onclick="refreshCompanyClientKyb(${c.id})">🔄 刷新 KYB</button>` : ''}</td>
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    <div style="color:#9ca3af;font-size:11px;margin-top:8px">共 ${list.length} 个客户</div>`;
}

// 手动刷新 KYB 状态：直接查 Sumsub 当前 applicant 详情，不等 applicantReviewed webhook
// （webhook 因故没收到/处理失败时用这个手动补齐本地状态）
// Manually refreshes KYB status: queries Sumsub for the applicant's current detail directly,
// instead of waiting for the applicantReviewed webhook (use this to manually backfill local state
// when the webhook was missed/failed to process)
async function refreshCompanyClientKyb(clientId) {
  try {
    const d = await api(`/api/company-clients/${clientId}/refresh-kyb`, 'POST', {});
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
    fullName: v('cc-fullname'),
    fullNameEn: v('cc-fullname-en') || undefined,
    addressCountry: v('cc-country'),
    ceo: {
      firstName: v('cc-ceo-fname'), lastName: v('cc-ceo-lname'),
      firstNameEn: v('cc-ceo-fname-en') || undefined, lastNameEn: v('cc-ceo-lname-en') || undefined,
      dob: v('cc-ceo-dob') || undefined,
    },
    residenceCountry: v('cc-residence'),
    notifyEmail: v('cc-email') || undefined,
    env: v('cc-env'),
  };
  if (!body.externalUserId || !body.fireblocksWorkspaceId || !body.fullName || !body.addressCountry
      || !body.ceo.firstName || !body.ceo.lastName || !body.residenceCountry) {
    alert('请完整填写 externalUserId、Workspace ID、公司名称、注册国家、CEO 姓名、居住国');
    return;
  }
  show('cc-res', { status: '创建中（正在调用 Sumsub 建 applicant）...' }, 'info');
  try {
    const d = await api('/api/company-clients', 'POST', body);
    show('cc-res', d, d.success ? 'ok' : 'er');
    if (d.success) await loadCompanyClients();
  } catch (e) { show('cc-res', { error: e.message }, 'er'); }
}

// 生成外部 WebSDK 链接（Permalink）：userId 取自所选客户的 externalUserId，levelName 手动填写，
// ttlInSecs 默认 86400（24 小时），对应 POST /resources/sdkIntegrations/levels/-/websdkLink
// Generates an external WebSDK link (Permalink): userId comes from the selected client's
// externalUserId, levelName is entered manually, ttlInSecs defaults to 86400 (24 hours), mapping
// to POST /resources/sdkIntegrations/levels/-/websdkLink
async function generateCompanyClientWebsdkLink() {
  const clientId = v('wl-client');
  if (!clientId) { alert('请先选择客户'); return; }
  const client = _companyClients.find(c => String(c.id) === clientId);
  if (!client) { alert('未找到该客户'); return; }
  const levelName = v('wl-level');
  if (!levelName) { alert('请填写 levelName'); return; }

  show('wl-res', { status: '生成中...' }, 'info');
  try {
    const d = await api('/api/company-clients/websdk-link', 'POST', {
      userId: client.external_user_id,
      levelName,
      ttlInSecs: parseInt(v('wl-ttl')) || 86400,
      env: client.env,
    });
    show('wl-res', d, d.success ? 'ok' : 'er');
  } catch (e) { show('wl-res', { error: e.message }, 'er'); }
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

  const body = { paymentType, address };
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
    matched_kyb_pending    : '<span style="color:#92400e">⏳ KYB 待通过</span>',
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
            <td style="padding:6px 4px">#${e.company_client_id ?? '-'}</td>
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

async function createCounterpartyDirectoryEntry() {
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
    env: v('cpd-env'),
    notes: v('cpd-notes') || undefined,
  };

  show('cpd-res', { status: '保存中...' }, 'info');
  try {
    const d = await api('/api/counterparties', 'POST', body);
    show('cpd-res', d, d.success ? 'ok' : 'er');
    if (d.success) await loadCounterpartyDirectory();
  } catch (e) { show('cpd-res', { error: e.message }, 'er'); }
}

async function loadCounterpartyDirectory() {
  const q = v('cpd-search');
  try {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    const d = await api(`/api/counterparties?${params.toString()}`);
    if (!d.success) return;
    _counterpartyDirectory = d.data || [];
    renderCounterpartyDirectoryList(_counterpartyDirectory);
    fillCounterpartyDirectorySelects(_counterpartyDirectory);
  } catch {}
}

function cpdDisplayName(entry) {
  if (entry.label) return entry.label;
  return entry.counterparty_type === 'company'
    ? (entry.counterparty_info?.fullName || entry.wallet_address)
    : [entry.counterparty_info?.firstName, entry.counterparty_info?.lastName].filter(Boolean).join(' ') || entry.wallet_address;
}

function renderCounterpartyDirectoryList(list) {
  const el = g('cpd-list');
  if (!list.length) {
    el.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:12px;text-align:center">尚未录入任何对手方</div>';
    return;
  }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="text-align:left;color:#6b7280;border-bottom:1px solid #e5e7eb">
        <th style="padding:6px 4px">名称</th><th style="padding:6px 4px">类型</th>
        <th style="padding:6px 4px">CEO</th>
        <th style="padding:6px 4px">钱包地址</th><th style="padding:6px 4px">Workspace</th>
        <th style="padding:6px 4px">关联客户</th><th style="padding:6px 4px"></th>
      </tr></thead>
      <tbody>
        ${list.map(e => `
          <tr style="border-bottom:1px solid #f3f4f6">
            <td style="padding:6px 4px">${cpdDisplayName(e)}</td>
            <td style="padding:6px 4px">${e.counterparty_type === 'company' ? '🏢' : '🧑'}</td>
            <td style="padding:6px 4px">${e.ceo_info ? [e.ceo_info.firstName, e.ceo_info.lastName].filter(Boolean).join(' ') : '-'}</td>
            <td style="padding:6px 4px"><code style="font-size:11px;word-break:break-all">${e.wallet_address}</code></td>
            <td style="padding:6px 4px"><code style="font-size:10px">${e.fireblocks_workspace_id || '-'}</code></td>
            <td style="padding:6px 4px">${e.company_client_id ? '#' + e.company_client_id : '-'}</td>
            <td style="padding:6px 4px"><button class="btn g" style="font-size:11px;padding:3px 10px" onclick="deleteCounterpartyDirectoryEntry(${e.id})">🗑️</button></td>
          </tr>`).join('')}
      </tbody>
    </table>
    </div>
    <div style="color:#9ca3af;font-size:11px;margin-top:8px">共 ${list.length} 条</div>`;
}

async function deleteCounterpartyDirectoryEntry(id) {
  if (!confirm('确认删除该对手方记录？')) return;
  try {
    await api(`/api/counterparties/${id}`, 'DELETE');
    await loadCounterpartyDirectory();
  } catch (e) { alert(`删除失败: ${e.message}`); }
}

// 填充出金 Step1 / Direct-submit / 入金检查 三处表单的「从地址簿选择」下拉框
// Fills the "select from directory" dropdowns in the Outbound Step 1 / Direct-submit / Inbound
// check forms
function fillCounterpartyDirectorySelects(list) {
  const opts = list.map(e => `<option value="${e.id}">${e.counterparty_type === 'company' ? '🏢' : '🧑'} ${cpdDisplayName(e)} (${e.wallet_address.slice(0, 10)}...)</option>`).join('');
  ['o-cpd-select', 'ds-cpd-select', 'ic-cpd-select'].forEach(id => {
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

// Direct-submit：选中后填充受益人 Counterparty 全部字段 + 联动场景类型
// Direct-submit: fills all Counterparty fields on selection, and updates the scenario type accordingly
function onSelectDirectSubmitDirectory() {
  const id = v('ds-cpd-select');
  if (!id) return;
  const entry = _counterpartyDirectory.find(e => String(e.id) === id);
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
  if (entry.currency_code) g('ds-currency').value = entry.currency_code;
  if (entry.crypto_chain)  g('ds-chain').value    = entry.crypto_chain;
}

// Direct-submit：选中后填充发送方 Applicant 全部字段（复用 /api/company-clients 数据，不新建接口）+ 联动场景类型
// Direct-submit: fills all Applicant fields on selection (reuses /api/company-clients data, no new endpoint) and updates the scenario type accordingly
async function onSelectDirectSubmitSender() {
  const id = v('ds-sender-select');
  if (!id) return;
  const client = _companyClients.find(c => String(c.id) === id);
  if (!client) return;

  const [, cpType] = v('ds-scenario').split('_');
  g('ds-scenario').value = `company_${cpType}`;
  onScenarioChange();

  g('ds-app-uid').value         = client.external_user_id || '';
  g('ds-app-fullname').value    = client.company_info?.fullName || '';
  g('ds-app-fullname-en').value = client.company_info?.fullNameEn || '';
  g('ds-app-regnum').value      = '';  // 本公司客户登记未维护 registrationNumber / not maintained on the company-client record
  g('ds-app-addrcountry').value = client.company_info?.address?.country || '';

  // Vault 绑定的钱包地址若已知则一并带出（取第一条有 address 的绑定；多条可在 Vault/Payment 绑定面板核对）
  // If the bound vault wallet address is known, fill it in too (takes the first binding that has an
  // address; multiple can be checked in the Vault/Payment binding panel)
  try {
    const d = await api(`/api/company-clients/${id}/vaults`);
    const bound = (d.success ? d.data || [] : []).find(binding => binding.address);
    if (bound) g('ds-app-wallet').value = bound.address;
  } catch { /* 静默失败，保留手动填写 / fail silently, leave manual entry available */ }
}

// 入金检查 Step B：选中后填充发送方（对手方）钱包 + 币种/链
// Inbound check Step B: fills the sender (counterparty) wallet + currency/chain on selection
function onSelectInboundCheckDirectory() {
  const id = v('ic-cpd-select');
  if (!id) return;
  const entry = _counterpartyDirectory.find(e => String(e.id) === id);
  if (!entry) return;
  g('ic-fromwallet').value = entry.wallet_address;
  if (entry.currency_code) g('ic-cur').value = entry.currency_code;
  if (entry.crypto_chain)  g('ic-c-chain').value = entry.crypto_chain;
}

// ── 启动 ─────────────────────────────────────────────
// Startup
window.onload = async () => {
  await loadMeta();
  readUrlParams();
  health();
  setWebhookUrl();
  refreshFbWorkspaces();
  loadFbVaultAddresses();
  loadFbIncomingRequests();
  loadCompanyClients();
  loadCompanyAutomationEvents();
  loadCounterpartyDirectory();
};
