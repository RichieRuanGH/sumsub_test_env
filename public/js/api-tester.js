// ════════════════════════════════════════════════════════
// API 目录
// API catalog
// ════════════════════════════════════════════════════════
const CATALOG = [
  {
    group: '📊 Transaction Monitoring — 交易创建',
    apis: [
      {
        id: 'submit_txn',
        name: 'Submit transaction',
        method: 'POST',
        path: '/resources/kyt/txns',
        desc: '为已有 applicant 提交交易（使用 applicantId），用于 KYT/AML 监控评分。',
        body: {
          applicantId: '',
          info: {
            type: 'transfer',
            direction: 'out',
            applicantWalletAddress: '0x...',
            counterpartyWalletAddress: '0x...',
            currencyCode: 'ETH',
            cryptoChain: 'ETH',
            amount: '1.0',
            txnDate: new Date().toISOString().split('T')[0]
          }
        }
      },
      {
        id: 'submit_txn_no_applicant',
        name: 'Submit transaction for non-existing applicant',
        method: 'POST',
        path: '/resources/kyt/txns',
        desc: '无已有 applicant 时提交交易（使用 externalUserId），系统自动创建 applicant 并评分。',
        body: {
          externalUserId: 'user_001',
          info: {
            type: 'transfer',
            direction: 'out',
            applicantWalletAddress: '0x...',
            counterpartyWalletAddress: '0x...',
            currencyCode: 'ETH',
            cryptoChain: 'ETH',
            amount: '1.0',
            txnDate: new Date().toISOString().split('T')[0]
          }
        }
      },
      {
        id: 'submit_txn_bulk',
        name: 'Submit transactions in bulk',
        method: 'POST',
        path: '/resources/kyt/misc/txns/import',
        desc: '⚠️ 批量提交交易记录。注意：Sumsub 要求 Content-Type 为 application/x-ndjson（换行分隔 JSON），每行一条交易。当前编辑器以 JSON 格式发送，实际使用时需注意格式差异。',
        body: {
          _note: '此接口使用 NDJSON 格式，每行一个 JSON 对象（不含外层数组）',
          applicantId: '',
          data: {
            txnId: '',
            applicant: { externalUserId: '', address: '' },
            counterparty: { externalUserId: '', fullName: '' },
            info: { direction: 'out', amount: '1.0', currencyCode: 'ETH' }
          }
        }
      },
      {
        id: 'import_txn_history',
        name: 'Import transaction history',
        method: 'POST',
        path: '/resources/kyt/misc/txns/importHistory',
        desc: '⚠️ 导入历史交易记录（补录存量数据）。同样使用 NDJSON 格式（application/x-ndjson）。',
        body: {
          _note: '此接口使用 NDJSON 格式，每行一个 JSON 对象',
          applicantId: '',
          data: {
            txnId: '',
            applicant: { externalUserId: '', address: '' },
            counterparty: { externalUserId: '', fullName: '' },
            info: { direction: 'out', amount: '1.0', currencyCode: 'ETH', txnDate: '2024-01-01' }
          }
        }
      }
    ]
  },
  {
    group: '✈️ Travel Rule',
    apis: [
      {
        id: 'find_tr_txns',
        name: 'Find specific Travel Rule transactions',
        method: 'GET',
        path: '/resources/kyt/txns/list',
        desc: '查询 Travel Rule 交易列表，支持多条件过滤。\n路径已由文档确认：/resources/kyt/txns/list（非 /resources/kyt/txns）。',
        query: [
          { name: 'applicantId',            label: 'applicantId',            hint: 'Applicant 内部 ID' },
          { name: 'applicantWalletAddress', label: 'applicantWalletAddress', hint: '钱包地址，如 0x...' },
          { name: 'direction',              label: 'direction',              hint: 'out / in' },
          { name: 'type',                   label: 'type',                   hint: 'transfer' },
          { name: 'limit',                  label: 'limit',                  hint: '默认 10' },
          { name: 'offset',                 label: 'offset',                 hint: '默认 0' }
        ]
      },
      {
        id: 'init_tr_sdk',
        name: 'Initiate SDK for Travel Rule transaction',
        method: 'POST',
        path: '/resources/tr/sdk/init',
        desc: '生成 Travel Rule WebSDK token，供前端 SDK 使用。已验证可正常调用。',
        body: {
          userId: 'user_001',
          ttlInSecs: 1800,
          levelName: 'travel-rule-sdk',
          txnInfo: {
            applicantWalletAddress: '0x...',
            counterpartyWalletAddress: '0x...',
            direction: 'out',
            amount: '1.0',
            currencyCode: 'ETH',
            cryptoChain: 'ETH'
          }
        }
      },
      {
        id: 'cancel_tr_txn',
        name: 'Cancel Travel Rule transaction',
        method: 'POST',
        path: '/resources/api/tr/{id}/cancel',
        desc: '取消指定 Travel Rule 交易。无 Request Body，仅需路径中的交易 ID。',
        pathParams: [{ name: 'id', label: 'id', hint: 'Sumsub 系统内唯一交易 ID', required: true }]
      },
      {
        id: 'confirm_reject_ownership',
        name: 'Confirm or reject transaction ownership',
        method: 'POST',
        path: '/resources/kyt/txns/{id}/ownership/{ownershipStatus}',
        desc: '确认或拒绝交易归属。ownershipStatus 填 confirmed（确认）或 unconfirmed（拒绝）。无 Request Body。',
        pathParams: [
          { name: 'id',              label: 'id',              hint: 'Sumsub 系统内唯一交易 ID', required: true },
          { name: 'ownershipStatus', label: 'ownershipStatus', hint: 'confirmed 或 unconfirmed',  required: true }
        ]
      },
      {
        id: 'confirm_wallet_ownership',
        name: 'Confirm wallet ownership',
        method: 'POST',
        path: '/resources/kyt/txns/{id}/travelRuleOwnership',
        desc: '将钱包与 applicant 关联（确认 Travel Rule 中的钱包归属）。提供 applicantId 或 applicantParticipant 二选一。',
        pathParams: [{ name: 'id', label: 'id', hint: 'Sumsub 系统内唯一交易 ID', required: true }],
        body: {
          applicantId: '',
          applicantParticipant: {
            fullName: '',
            externalUserId: '',
            type: 'individual'
          }
        }
      },
      {
        id: 'import_wallets',
        name: 'Import wallet addresses',
        method: 'POST',
        path: '/resources/kyt/walletAddress/import',
        desc: '批量导入钱包地址到 Wallet Address Book（WAB）。每次最多 10,000 条。walletAddress 与 walletAddressHash 二选一（或同时提供用于校验）。',
        body: {
          items: [
            {
              walletAddress: '0x...',
              asset: 'ETH',
              chain: 'ETH'
            }
          ]
        }
      },
      {
        id: 'get_wallet',
        name: 'Get wallet address record',
        method: 'GET',
        path: '/resources/api/tr/walletAddress',
        desc: '从 Wallet Address Book（WAB）查询钱包地址记录。使用 value 查询参数传入钱包地址或其 SHA256 哈希值。',
        query: [
          { name: 'value', label: 'value', hint: '钱包地址或 SHA256 哈希值，如 0x04135e6dAab96e127EadBBA41F345C59451A65E5' }
        ]
      },
      {
        id: 'delete_wallet',
        name: 'Remove wallet address record',
        method: 'DELETE',
        path: '/resources/api/tr/walletAddress',
        desc: '从 Wallet Address Book（WAB）删除钱包地址记录。使用 value 查询参数传入钱包地址或其 SHA256 哈希值。',
        query: [
          { name: 'value', label: 'value', hint: '钱包地址或 SHA256 哈希值', required: true }
        ]
      },
      {
        id: 'update_wallet',
        name: 'Update wallet address',
        method: 'PATCH',
        path: '/resources/kyt/txns/{id}/applicantWalletAddress',
        desc: '修正指定交易（txnId）上的 applicant 钱包地址。用于提交交易后发现钱包地址有误时更正。',
        pathParams: [{ name: 'id', label: 'id（交易 ID）', hint: 'Sumsub 系统内唯一交易 ID', required: true }],
        body: { walletAddress: '0x...' }
      },
      {
        id: 'wallet_attribution',
        name: 'Standalone wallet attribution',
        method: 'POST',
        path: '/resources/api/wallet-attribution',
        desc: '独立钱包归因分析（不关联具体交易或 applicant）。cryptoChain 与 currencyCode 二选一必填。',
        body: {
          walletAddress: '0x...',
          cryptoChain: 'ETH',
          currencyCode: 'ETH',
          contractAddress: ''
        }
      },
      {
        id: 'get_vasps',
        name: 'Get available VASPs',
        method: 'GET',
        path: '/resources/vasps/-;hidden=false',
        desc: '获取可接收 Travel Rule 数据的 VASP 列表。路径中 -;hidden=false 为 Sumsub 的矩阵参数过滤语法，表示查询所有非隐藏 VASP。',
        query: [
          { name: 'limit',  label: 'limit',  hint: '默认 10，最大建议 100' },
          { name: 'offset', label: 'offset', hint: '默认 0' },
          { name: 'order',  label: 'order',  hint: '排序字段（支持升序/降序）' }
        ]
      },
      {
        id: 'get_vasp_info',
        name: 'Get VASP information',
        method: 'GET',
        path: '/resources/api/vasps/{id}/one',
        desc: '查询指定 VASP 的详细信息。',
        pathParams: [{ name: 'id', label: 'id', hint: '唯一 VASP 标识符', required: true }]
      }
    ]
  }
];

// ════════════════════════════════════════════════════════
// 状态
// State
// ════════════════════════════════════════════════════════
let currentEnv  = 'sandbox';
let currentApi  = null;


// ════════════════════════════════════════════════════════
// 环境初始化
// Environment initialization
// ════════════════════════════════════════════════════════
async function loadMeta() {
  try {
    const r = await fetch('/api/tr/meta').then(r => r.json());
    if (!r.success) return;
    const { environments, defaultEnv } = r.data;
    currentEnv = defaultEnv || 'sandbox';

    const el = g('env-pills');
    el.innerHTML = environments.map(e => `
      <button class="env-pill ${e.key === currentEnv ? 'active ' + e.key : ''}"
              onclick="selectEnv('${e.key}','${e.configured}')">
        ${e.key === 'production' ? '🔴' : '🧪'} ${e.label}${e.configured ? '' : ' ⚠️'}
      </button>
    `).join('');
  } catch {}
}

function selectEnv(key, configured) {
  if (key === 'production' && !window._prodConfirmed) {
    if (!confirm('⚠️ 即将切换到 Production 生产环境，所有请求将操作真实数据。确认继续？')) return;
    window._prodConfirmed = true;
  }
  currentEnv = key;
  document.querySelectorAll('.env-pill').forEach(b => {
    b.className = `env-pill ${b.textContent.includes(key === 'sandbox' ? '🧪' : '🔴') ? 'active ' + key : ''}`;
  });
  g('prod-warn').style.display = key === 'production' ? 'inline-block' : 'none';
  updateUrlPreview();
}

// ════════════════════════════════════════════════════════
// 侧边栏渲染
// Sidebar rendering
// ════════════════════════════════════════════════════════
function renderSidebar() {
  const el = g('api-list');
  el.innerHTML = CATALOG.map((grp, gi) => `
    <div class="group-wrap" data-gi="${gi}">
      <div class="group-title" onclick="toggleGroup(${gi},this)">
        <span class="arrow">▾</span> ${grp.group}
      </div>
      <div class="group-body" id="grp-${gi}" style="max-height:9999px">
        ${grp.apis.map(api => `
          <div class="api-item" id="item-${api.id}" onclick="selectApi('${api.id}')">
            <span class="mb mb-${api.method}">${api.method}</span>
            <span class="api-item-name">${api.name}</span>
          </div>
        `).join('')}
      </div>
    </div>
  `).join('');
}

function toggleGroup(gi, titleEl) {
  const body = g(`grp-${gi}`);
  const collapsed = titleEl.classList.toggle('collapsed');
  body.classList.toggle('collapsed', collapsed);
  if (!collapsed) body.style.maxHeight = '9999px';
}

function filterAPIs(q) {
  q = q.toLowerCase().trim();
  document.querySelectorAll('.api-item').forEach(el => {
    el.classList.toggle('hidden', q && !el.textContent.toLowerCase().includes(q));
  });
}

// ════════════════════════════════════════════════════════
// API 选择与表单渲染
// API selection and form rendering
// ════════════════════════════════════════════════════════
function selectApi(id) {
  const api = CATALOG.flatMap(g => g.apis).find(a => a.id === id);
  if (!api) return;
  currentApi = api;

  document.querySelectorAll('.api-item').forEach(el => el.classList.remove('active'));
  const item = g(`item-${id}`);
  if (item) { item.classList.add('active'); item.scrollIntoView({ block: 'nearest' }); }

  g('welcome').style.display    = 'none';
  g('api-panel').style.display  = 'block';
  g('card-resp').style.display  = 'none';

  // Header
  const ph = g('ph-method');
  ph.textContent  = api.method;
  ph.className    = `panel-method mb mb-${api.method}`;
  g('ph-path').textContent = api.path;
  g('ph-desc').textContent = api.desc;

  // Path params
  const hasPath = api.pathParams?.length > 0;
  g('card-path-params').style.display = hasPath ? 'block' : 'none';
  if (hasPath) {
    g('path-param-fields').innerHTML = api.pathParams.map(p => `
      <div class="field">
        <label>${p.label}${p.required ? ' <span class="req">*</span>' : ''}</label>
        <input id="pp-${p.name}" placeholder="${p.hint || ''}" oninput="updateUrlPreview()"/>
      </div>
    `).join('');
  }

  // Query params
  const hasQuery = api.query?.length > 0;
  g('card-query-params').style.display = hasQuery ? 'block' : 'none';
  if (hasQuery) {
    g('query-param-fields').innerHTML = `
      <div class="field-row" style="flex-wrap:wrap">
        ${api.query.map(p => `
          <div class="field" style="min-width:180px">
            <label>${p.label}</label>
            <input id="qp-${p.name}" placeholder="${p.hint || ''}" oninput="updateUrlPreview()"/>
          </div>
        `).join('')}
      </div>`;
  }

  // Body
  const hasBody = api.body !== undefined;
  g('card-body').style.display = hasBody ? 'block' : 'none';
  if (hasBody) {
    g('body-editor').value = JSON.stringify(api.body, null, 2);
    g('body-editor').classList.remove('err');
    g('body-err').style.display = 'none';
  }

  updateUrlPreview();
}

// ════════════════════════════════════════════════════════
// URL 预览（随参数输入实时更新）
// URL preview (updates live as parameters are entered)
// ════════════════════════════════════════════════════════
function buildResolvedPath() {
  if (!currentApi) return '';

  // 用户覆盖路径优先
  // User-overridden path takes priority
  const override = v('path-override');
  let path = override || currentApi.path;

  // 替换路径参数（覆盖路径中也支持 {param} 占位符）
  // Substitute path parameters (the {param} placeholder is also supported in the overridden path)
  (currentApi.pathParams || []).forEach(p => {
    const val = v(`pp-${p.name}`);
    path = path.replace(`{${p.name}}`, val || `{${p.name}}`);
  });

  // 拼接查询参数（GET / DELETE，仅未覆盖时或覆盖路径不含 ? 时附加）
  // Append query parameters (GET / DELETE only, and only when not overridden or the overridden path has no ?)
  if (['GET', 'DELETE'].includes(currentApi.method) && currentApi.query) {
    const qs = currentApi.query
      .map(p => { const val = v(`qp-${p.name}`); return val ? `${p.name}=${encodeURIComponent(val)}` : ''; })
      .filter(Boolean).join('&');
    if (qs) path += (path.includes('?') ? '&' : '?') + qs;
  }
  return path;
}

function updateUrlPreview() {
  const path = buildResolvedPath();
  g('url-preview').textContent = `${currentApi?.method || ''} https://api.sumsub.com${path}`;
}

// ════════════════════════════════════════════════════════
// 执行请求
// Execute request
// ════════════════════════════════════════════════════════
async function execute() {
  if (!currentApi) return;

  // 路径参数验证
  // Path parameter validation
  for (const p of currentApi.pathParams || []) {
    if (p.required && !v(`pp-${p.name}`)) {
      alert(`请填写必填路径参数：${p.label}`);
      return;
    }
  }

  // 解析 body
  // Parse body
  let parsedBody = undefined;
  if (currentApi.body !== undefined) {
    try {
      parsedBody = JSON.parse(g('body-editor').value || '{}');
      g('body-editor').classList.remove('err');
      g('body-err').style.display = 'none';
    } catch {
      g('body-editor').classList.add('err');
      g('body-err').style.display = 'inline';
      return;
    }
  }

  const resolvedPath = buildResolvedPath();
  const btn = g('exec-btn');
  btn.disabled     = true;
  btn.textContent  = '⏳ 请求中...';

  const t0 = Date.now();
  try {
    const resp = await fetch('/api/tr/proxy', {
      method : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body   : JSON.stringify({
        method: currentApi.method,
        path  : resolvedPath,
        body  : parsedBody,
        env   : currentEnv,
      }),
    });
    const elapsed = Date.now() - t0;
    const json    = await resp.json();
    showResponse(resp.status, json, elapsed);
  } catch (e) {
    showResponse(0, { error: e.message }, Date.now() - t0);
  } finally {
    btn.disabled    = false;
    btn.textContent = '▶ 执行请求';
  }
}

// ════════════════════════════════════════════════════════
// 响应展示
// Response display
// ════════════════════════════════════════════════════════
function showResponse(httpStatus, json, ms) {
  g('card-resp').style.display = 'block';
  g('card-resp').scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const sb = g('resp-status');
  const displayStatus = json.status || httpStatus;
  sb.textContent = displayStatus ? `HTTP ${displayStatus}` : (json.success ? 'OK' : 'Error');
  sb.className   = `status-badge ${displayStatus >= 500 ? 's5xx' : displayStatus >= 400 ? 's4xx' : 's2xx'}`;

  g('resp-time').textContent = `${ms} ms`;
  g('resp-body').innerHTML   = colorizeJson(JSON.stringify(json, null, 2));
  window._lastResp = JSON.stringify(json, null, 2);

  // 错误类型智能提示
  // Smart error-type hint
  const hint   = g('err-hint');
  const errMsg = json?.error?.description || '';
  if (!json.success && errMsg) {
    if (errMsg === 'HTTP 404 Not Found') {
      hint.className = 'err-hint show err-route';
      hint.innerHTML = `⚠️ <strong>路由级 404</strong>：API 路径不存在或当前账号无权访问该端点。<br/>
        建议：在上方「✏️ 覆盖路径」中尝试不同的路径格式（如将 <code>/resources/kyt/txns</code> 改为 <code>/resources/kyt/txns/list</code>），或查阅 Sumsub 文档确认正确路径。`;
    } else if (errMsg.includes('not found') || errMsg.includes('Not Found')) {
      hint.className = 'err-hint show err-biz';
      hint.innerHTML = `⚠️ <strong>记录级 404</strong>：路由正常，但指定的记录不存在。请确认参数值（如 applicantId / walletAddress / txnId）是否正确。`;
    } else if (errMsg.includes('Invalid parameters') || displayStatus === 400) {
      hint.className = 'err-hint show err-params';
      hint.innerHTML = `⚠️ <strong>参数错误 400</strong>：路由存在，但请求参数不符合要求。<br/>
        可能缺少必填字段，或参数格式有误。请参考 Sumsub 文档检查 Request Body / Query 参数。`;
    } else {
      hint.className = 'err-hint';
    }
  } else {
    hint.className = 'err-hint';
  }
}

function colorizeJson(str) {
  return str
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/("(?:[^"\\]|\\.)*")\s*:/g,     '<span class="jk">$1</span>:')
    .replace(/:\s*("(?:[^"\\]|\\.)*")/g,     ': <span class="js">$1</span>')
    .replace(/:\s*(-?\d+\.?\d*(?:[eE][+-]?\d+)?)/g, ': <span class="jn">$1</span>')
    .replace(/:\s*(true|false)/g,             ': <span class="jb">$1</span>')
    .replace(/:\s*(null)/g,                   ': <span class="jz">$1</span>');
}

function copyResp() {
  if (!window._lastResp) return;
  navigator.clipboard.writeText(window._lastResp)
    .then(() => { const b = event.target; b.textContent='已复制'; setTimeout(()=>b.textContent='复制',1500); })
    .catch(() => alert('复制失败，请手动复制'));
}

// ════════════════════════════════════════════════════════
// 工具
// Utilities
// ════════════════════════════════════════════════════════
function formatBody() {
  try {
    const parsed = JSON.parse(g('body-editor').value);
    g('body-editor').value = JSON.stringify(parsed, null, 2);
    g('body-editor').classList.remove('err');
    g('body-err').style.display = 'none';
  } catch {
    g('body-editor').classList.add('err');
    g('body-err').style.display = 'inline';
  }
}

function resetForm() {
  if (!currentApi) return;
  g('path-override').value = '';
  selectApi(currentApi.id);
}

// ════════════════════════════════════════════════════════
// 初始化
// Initialization
// ════════════════════════════════════════════════════════
window.onload = async () => {
  await loadMeta();
  renderSidebar();
};
