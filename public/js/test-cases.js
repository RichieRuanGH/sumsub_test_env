
// ══ 环境 / Level 元信息 ════════════════════════════════════
// ══ Environment / Level metadata ════════════════════════════════════
let META = { environments: [], defaultEnv: 'sandbox', levelNames: ['travel-rule-sdk'] };
let currentEnv = 'sandbox';

async function loadMeta() {
  try {
    const resp = await fetch('/api/tr/meta').then(r => r.json());
    if (resp.success) META = resp.data;
  } catch (e) {
    console.warn('加载 /api/tr/meta 失败，使用默认值', e.message);
  }
  currentEnv = META.defaultEnv || 'sandbox';
  renderEnvOptions();
  renderLevelOptions();
}

function renderEnvOptions() {
  const el = g('env-options');
  el.innerHTML = META.environments.map(e => `
    <label class="env-opt ${e.key === currentEnv ? 'checked ' + e.key : ''}" onclick="selectEnv('${e.key}')">
      <input type="radio" name="env-radio" value="${e.key}" ${e.key === currentEnv ? 'checked' : ''}/>
      <span class="env-dot ${e.configured ? 'ok' : 'missing'}"></span>
      <div>
        <div class="env-opt-label">${e.key === 'production' ? '🔴' : '🧪'} ${e.label}</div>
        <div class="env-opt-sub">${e.configured ? '已配置凭证' : '⚠️ 未配置 appToken/secretKey'}</div>
      </div>
    </label>
  `).join('');
}

function selectEnv(key) {
  currentEnv = key;
  renderEnvOptions();
  const card = g('env-card');
  const warn = g('prod-warning');
  if (key === 'production') {
    card.classList.add('is-prod');
    warn.classList.add('show');
  } else {
    card.classList.remove('is-prod');
    warn.classList.remove('show');
  }
}

function renderLevelOptions() {
  const sel = g('level-select');
  const opts = (META.levelNames || ['travel-rule-sdk']).map(l => `<option value="${l}">${l}</option>`);
  opts.push('<option value="__custom__">✏️ 自定义...</option>');
  sel.innerHTML = opts.join('');
  onLevelSelectChange();
}

function onLevelSelectChange() {
  const isCustom = g('level-select').value === '__custom__';
  g('level-custom-col').style.display = isCustom ? 'block' : 'none';
}

function getSelectedLevel() {
  const sel = g('level-select').value;
  return sel === '__custom__' ? (v('level-custom') || 'travel-rule-sdk') : sel;
}

// ══ 预设用例数据 ════════════════════════════════════════
// ══ Preset test case data ════════════════════════════════════════
const PRESETS = {
  ind_b2: {
    name     : '个人用户 · 新钱包（分支2）',
    type     : 'individual',
    indInfo  : { firstName: 'Zhang', lastName: 'Wei', country: 'CHN' },
    fromWallet: '',           // 空 = 运行时随机生成 / empty = randomly generated at runtime
    toWallet : '0xCounterpartyIndividual001',
    amount   : '1.5', currency: 'ETH', chain: '',
    uid      : '',            // 空 = 运行时用 timestamp / empty = use timestamp at runtime
    email    : '',
    note     : '全新个人钱包，将触发分支2：创建 applicant → 生成 WebSDK → 发邮件',
  },
  ind_b1: {
    name     : '个人用户 · 已有 case（分支1）',
    type     : 'individual',
    indInfo  : { firstName: 'Existing', lastName: 'User', country: 'CHN' },
    fromWallet: 'FETCH_EXISTING',  // 运行时从 API 查询 / fetched from the API at runtime
    toWallet : '0xCounterpartyExisting001',
    amount   : '2.0', currency: 'ETH', chain: '',
    uid      : 'user_existing_001',
    email    : '',
    note     : '将先查询已有 KYT 交易记录，使用其钱包地址触发分支1（直接提交 TR）',
  },
  co_basic: {
    name     : '机构 · 新公司（分支2）',
    type     : 'company',
    compInfo : { companyName: 'Test Exchange Inc.', registrationNumber: 'REG-SG-001', country: 'SGP' },
    fromWallet: '',
    toWallet : '0xCounterpartyCorp001',
    amount   : '100', currency: 'USDT', chain: 'ERC20',
    uid      : '',
    email    : '',
    note     : '公司类型 applicant，含公司名和注册号',
  },
  co_vasp: {
    name     : 'VASP 完整信息（分支2）',
    type     : 'company',
    compInfo : { companyName: 'Test Exchange Inc.', registrationNumber: 'REG-SG-001', country: 'SGP' },
    vasp     : {
      ov: { name: 'Test Exchange Inc.', lei: 'LEISG00001', bic: 'TESTSGX1', country: 'SGP' },
      bv: { name: 'Counter VASP Corp.', lei: 'LEIUS00001', bic: 'CVASPU21', country: 'USA' },
    },
    fromWallet: '0xVASP_SGP_TestExchange001',
    toWallet  : '0xVASP_USA_CounterVASP001',
    amount    : '500', currency: 'USDT', chain: 'ERC20',
    uid       : '',
    email     : '',
    note      : '机构间 Travel Rule，含发起方/受益方 VASP 的 LEI、BIC、国家信息',
  },
  custom: {
    name: '自定义测试用例', type: 'individual',
  },
};

// ══ 加载预设 ═════════════════════════════════════════════
// ══ Load preset ═════════════════════════════════════════════
async function loadPreset(key) {
  // 高亮选中按钮
  // Highlight the selected button
  document.querySelectorAll('.case-btn').forEach(b => b.classList.remove('active'));
  const btnId = { ind_b2:'btn-ind-b2', ind_b1:'btn-ind-b1', co_basic:'btn-co-basic', co_vasp:'btn-co-vasp', custom:'btn-custom' }[key];
  if (btnId) g(btnId).classList.add('active');

  const p = PRESETS[key];
  if (!p) return;

  if (key === 'custom') { clearForm(); return; }

  g('case-name').value = p.name;

  // Applicant 类型
  // Applicant type
  document.querySelector(`input[name=app-type][value="${p.type}"]`).checked = true;
  onTypeChange();

  // 个人信息
  // Individual info
  if (p.indInfo) {
    g('i-fname').value   = p.indInfo.firstName  || '';
    g('i-lname').value   = p.indInfo.lastName   || '';
    g('i-country').value = p.indInfo.country     || '';
    g('i-dob').value     = p.indInfo.dob         || '';
  }

  // 机构信息
  // Company info
  if (p.compInfo) {
    g('c-name').value    = p.compInfo.companyName        || '';
    g('c-regno').value   = p.compInfo.registrationNumber || '';
    g('c-country').value = p.compInfo.country            || '';
  }

  // VASP
  if (p.vasp) {
    g('ov-name').value    = p.vasp.ov?.name    || '';
    g('ov-lei').value     = p.vasp.ov?.lei     || '';
    g('ov-bic').value     = p.vasp.ov?.bic     || '';
    g('ov-country').value = p.vasp.ov?.country || '';
    g('bv-name').value    = p.vasp.bv?.name    || '';
    g('bv-lei').value     = p.vasp.bv?.lei     || '';
    g('bv-bic').value     = p.vasp.bv?.bic     || '';
    g('bv-country').value = p.vasp.bv?.country || '';
  } else {
    ['ov-name','ov-lei','ov-bic','ov-country','bv-name','bv-lei','bv-bic','bv-country'].forEach(id => g(id).value = '');
  }

  // 交易信息
  // Transaction info
  if (p.fromWallet === 'FETCH_EXISTING') {
    g('t-from').value = '（正在查询已有 KYT 记录...）';
    g('t-from').disabled = true;
    try {
      const resp = await fetch(`/api/tr/txns?limit=10&env=${currentEnv}`).then(r => r.json());
      const txns = resp?.data?.list || resp?.data?.items || [];
      const hit  = txns.find(t => t.info?.applicantWalletAddress);
      g('t-from').disabled = false;
      g('t-from').value = hit?.info?.applicantWalletAddress || '';
      if (!hit) addLog('y', '⚠️ 未找到已有 KYT 记录，请手动填写 fromWallet 或先运行分支2创建记录');
      else      addLog('g', `✅ 已找到已有 KYT 钱包：${hit.info.applicantWalletAddress}`);
    } catch(e) {
      g('t-from').disabled = false;
      g('t-from').value = '';
      addLog('r', '❌ 查询失败：' + e.message);
    }
  } else {
    g('t-from').disabled = false;
    g('t-from').value = p.fromWallet || '';
  }

  g('t-to').value   = p.toWallet  || '';
  g('t-amt').value  = p.amount    || '1.0';
  g('t-cur').value  = p.currency  || 'ETH';
  g('t-chain').value = p.chain    || '';
  g('t-txnid').value = '';
  g('t-uid').value  = p.uid       || `user_${Date.now()}`;

  showResultCard(false);
}

// ══ Applicant 类型切换 ══════════════════════════════════
// ══ Applicant type switch ══════════════════════════════════
function onTypeChange() {
  const type = document.querySelector('input[name=app-type]:checked')?.value;
  const isCompany = type === 'company';
  g('card-individual').style.display = isCompany ? 'none'  : 'block';
  g('card-company').style.display    = isCompany ? 'block' : 'none';
  g('card-vasp').style.display       = isCompany ? 'block' : 'none';
}

// ══ 运行测试 ═════════════════════════════════════════════
// ══ Run test ═════════════════════════════════════════════
async function runTest() {
  const type = document.querySelector('input[name=app-type]:checked')?.value || 'individual';
  const isCompany = type === 'company';

  const fromWallet = v('t-from') || `0xMockNew_${Date.now()}`;
  const toWallet   = v('t-to')   || `0xCounterparty_${Date.now().toString().slice(-8)}`;
  const userId     = v('t-uid')  || `user_${Date.now()}`;

  // 构造 applicantInfo
  // Build applicantInfo
  let applicantInfo = {};
  if (!isCompany) {
    if (v('i-fname'))   applicantInfo.firstName  = v('i-fname');
    if (v('i-lname'))   applicantInfo.lastName   = v('i-lname');
    if (v('i-country')) applicantInfo.country    = v('i-country').toUpperCase();
    if (v('i-dob'))     applicantInfo.dob        = v('i-dob');
  } else {
    if (v('c-name'))    applicantInfo.companyName          = v('c-name');
    if (v('c-regno'))   applicantInfo.registrationNumber   = v('c-regno');
    if (v('c-country')) applicantInfo.country              = v('c-country').toUpperCase();
  }

  // 构造 VASP info
  // Build VASP info
  let vasp = null;
  if (isCompany && (v('ov-name') || v('bv-name'))) {
    vasp = {};
    if (v('ov-name')) {
      vasp.originatorVasp = { vaspName: v('ov-name') };
      if (v('ov-lei'))     vasp.originatorVasp.vaspLei     = v('ov-lei');
      if (v('ov-bic'))     vasp.originatorVasp.vaspBic     = v('ov-bic');
      if (v('ov-country')) vasp.originatorVasp.vaspCountry = v('ov-country').toUpperCase();
    }
    if (v('bv-name')) {
      vasp.beneficiaryVasp = { vaspName: v('bv-name') };
      if (v('bv-lei'))     vasp.beneficiaryVasp.vaspLei     = v('bv-lei');
      if (v('bv-bic'))     vasp.beneficiaryVasp.vaspBic     = v('bv-bic');
      if (v('bv-country')) vasp.beneficiaryVasp.vaspCountry = v('bv-country').toUpperCase();
    }
  }

  const selectedLevel = getSelectedLevel();

  // 生产环境二次确认，避免误操作产生真实记录
  // Double confirmation for production environment to avoid creating real records by mistake
  if (currentEnv === 'production') {
    const ok = confirm('⚠️ 即将对 Production 生产环境运行此测试用例，将产生真实的 Sumsub 记录。确认继续？');
    if (!ok) return;
  }

  const body = {
    userId,
    applicantType : type,
    applicantInfo,
    applicantWalletAddress    : fromWallet,
    counterpartyWalletAddress : toWallet,
    amount      : parseFloat(v('t-amt'))  || 1.0,
    currencyCode: v('t-cur') || 'ETH',
    levelName   : selectedLevel,
    env         : currentEnv,
  };
  if (v('t-chain'))  body.cryptoChain = v('t-chain');
  if (v('t-txnid'))  body.txnId       = v('t-txnid');
  if (v('t-email'))  body.email       = v('t-email');
  if (v('t-name'))   body.name        = v('t-name');
  if (vasp)          body.vasp        = vasp;

  showResultCard(true);
  clearLogs();
  g('run-btn').disabled = true;

  addLog('b', `▶ 运行用例：${v('case-name')}`);
  addLog('b', `   环境: ${currentEnv} | level: ${selectedLevel}`);
  addLog('b', `   类型: ${type} | fromWallet: ${fromWallet}`);
  if (isCompany && vasp) addLog('b', `   VASP: ${vasp.originatorVasp?.vaspName || ''} → ${vasp.beneficiaryVasp?.vaspName || ''}`);

  try {
    const resp = await fetch('/api/tr/init/out', {
      method : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body   : JSON.stringify(body),
    }).then(r => r.json());

    g('run-btn').disabled = false;

    if (resp.success && resp.data?.token) {
      addLog('g', `✅ Applicant 确认 / 创建成功`);
      addLog('g', `✅ WebSDK Token 获取成功`);
      if (resp.data._emailSent) addLog('g', `📧 邮件已自动发送至 ${v('t-email')}`);
      else if (v('t-email'))    addLog('y', `⚠️ 邮件发送失败，请检查 Mailtrap 配置`);
      if (resp.data._sdkUrl) {
        addLog('b', `🔗 SDK URL: ${resp.data._sdkUrl}`);
        g('result-tl').innerHTML += `
          <div style="margin-top:8px">
            <a href="/travel-rule.html?token=${encodeURIComponent(resp.data.token)}&direction=out"
               target="_blank" class="btn p" style="display:inline-block;text-decoration:none">
               ▶ 在 SDK 面板中启动 WebSDK →
            </a>
          </div>`;
      }
      setBadge('✅ 通过', '#dcfce7', '#166534');
    } else {
      addLog('r', `❌ 失败：${JSON.stringify(resp.error || resp)}`);
      setBadge('❌ 失败', '#fef2f2', '#991b1b');
    }

    showRaw(resp, resp.success);
  } catch(e) {
    g('run-btn').disabled = false;
    addLog('r', `❌ 网络错误：${e.message}`);
    setBadge('❌ 错误', '#fef2f2', '#991b1b');
  }
}

// ══ 工具函数 ═════════════════════════════════════════════
// ══ Utility functions ═════════════════════════════════════════════
function genWallet(inputId) {
  const chars = '0123456789abcdef';
  let addr = '0x';
  for (let i = 0; i < 40; i++) addr += chars[Math.floor(Math.random() * 16)];
  g(inputId).value = addr;
}

function clearForm() {
  ['case-name','i-fname','i-lname','i-country','i-dob',
   'c-name','c-regno','c-country',
   'ov-name','ov-lei','ov-bic','ov-country',
   'bv-name','bv-lei','bv-bic','bv-country',
   't-uid','t-from','t-to','t-chain','t-txnid','t-email','t-name']
    .forEach(id => { if (g(id)) g(id).value = ''; });
  g('case-name').value = '自定义测试用例';
  g('t-amt').value     = '1.0';
  g('t-cur').value     = 'ETH';
  g('t-from').disabled = false;
  document.querySelector('input[name=app-type][value=individual]').checked = true;
  onTypeChange();
  showResultCard(false);
}

function addLog(color, text) {
  const c = g('result-tl');
  const t = new Date().toLocaleTimeString();
  c.innerHTML += `
    <div class="tli">
      <span class="dot ${color}"></span>
      <div><div>${text}</div><div class="tltime">${t}</div></div>
    </div>`;
}

function clearLogs() { g('result-tl').innerHTML = ''; g('result-raw').className = 'res'; }
function clearResults() { showResultCard(false); clearLogs(); }

function showResultCard(show) { g('result-card').style.display = show ? 'block' : 'none'; }

function setBadge(text, bg, color) {
  const b = g('result-badge');
  b.textContent = text;
  b.style.background = bg;
  b.style.color = color;
}

function showRaw(data, success) {
  const el = g('result-raw');
  el.className = `res show ${success ? 'ok' : 'er'}`;
  el.innerHTML = `<pre>${JSON.stringify(data, null, 2)}</pre>`;
}

// ══ 初始化 ════════════════════════════════════════════════
// ══ Initialization ════════════════════════════════════════════════
window.onload = async () => {
  await loadMeta();
  loadPreset('ind_b2');
};
