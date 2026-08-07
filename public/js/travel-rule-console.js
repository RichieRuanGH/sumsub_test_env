// ── Travel Rule 控制台：「记录总览看板」逻辑 ─────────────────────────
// Travel Rule console: "records overview dashboard" logic
//
// 2026-08-08 创建：该页面仅用于布局展示调整测试，暂时先不使用，之后有需要再进行调整
//
// 独立文件，只服务于 travel-rule-console.html 新增的 #p-dashboard 面板，不修改/依赖
// travel-rule.js 内部实现（只复用它暴露的全局函数 api()/g()/v()/tab() 和状态变量
// currentEnv/currentCredentialId）。数据全部来自既有只读接口，不新增任何后端路由：
//   GET /api/tr/direct-submit/history   本地「直接提交」历史（本项目自己落库）
//   GET /api/tr/txns/:id/status         查询单条记录最新状态
//   GET /api/tr/txns/:id/status-history 查询单条记录状态记录历史
//   GET /api/tr/txns                    按钱包/方向浏览 Sumsub 侧全部记录
//
// A standalone file that only serves the new #p-dashboard panel added by
// travel-rule-console.html — it doesn't modify or reach into travel-rule.js's internals
// (it only reuses the global helpers/state travel-rule.js already exposes: api()/g()/v()/tab()
// and currentEnv/currentCredentialId). All data comes from existing read-only endpoints; no
// new backend route is introduced.

const SCENARIO_ICON = {
  individual_individual: '🧑→🧑', individual_company: '🧑→🏢',
  company_individual: '🏢→🧑', company_company: '🏢→🏢',
};

function dashPartyLabel(type, info) {
  if (!info) return '-';
  if (type === 'company') return info.fullName || info.fullNameEn || '-';
  return [info.firstName, info.lastName].filter(Boolean).join(' ') || '-';
}

function dashCredQS() {
  return currentCredentialId ? `&topBarCredentialId=${encodeURIComponent(currentCredentialId)}` : '';
}

let _dashHistory = [];

async function loadDashboard() {
  const scenario = v('dash-scenario');
  const successFilter = v('dash-success');
  const limit = v('dash-limit') || 50;
  const box = g('dash-list');
  box.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:20px;text-align:center">加载中...</div>';
  try {
    let path = `/api/tr/direct-submit/history?env=${currentEnv}&limit=${limit}${dashCredQS()}`;
    if (scenario) path += `&scenario=${encodeURIComponent(scenario)}`;
    const resp = await api(path);
    let items = resp.success ? (resp.data?.items || []) : [];
    if (successFilter) items = items.filter(it => String(it.success) === successFilter);
    _dashHistory = items;
    renderDashStats(items);
    renderDashTable(items);
  } catch (e) {
    box.innerHTML = `<div class="res show er"><pre>${e.message}</pre></div>`;
  }
}

function renderDashStats(items) {
  const total = items.length;
  const ok = items.filter(it => it.success).length;
  const failed = total - ok;
  const last24h = items.filter(it => Date.now() - new Date(it.created_at).getTime() < 86400000).length;
  g('dash-stats').innerHTML = `
    <div class="stat-card"><div class="num">${total}</div><div class="lbl">本页记录数</div></div>
    <div class="stat-card"><div class="num" style="color:#166534">${ok}</div><div class="lbl">提交成功</div></div>
    <div class="stat-card"><div class="num" style="color:#991b1b">${failed}</div><div class="lbl">提交失败</div></div>
    <div class="stat-card"><div class="num" style="color:#4f6ef7">${last24h}</div><div class="lbl">近24小时</div></div>
  `;
}

function renderDashTable(items) {
  const box = g('dash-list');
  if (!items.length) {
    box.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:20px;text-align:center">暂无记录</div>';
    return;
  }
  const rows = items.map((it, i) => {
    const appLabel = dashPartyLabel(it.applicant_type, it.applicant_info);
    const cpLabel  = dashPartyLabel(it.counterparty_type, it.counterparty_info);
    const chip = it.success ? '<span class="chip chip-ok">✅ 成功</span>' : '<span class="chip chip-er">❌ 失败</span>';
    const tid = it.txn_id || '';
    return `
      <tr class="rec-row" onclick="toggleDashDetail(${i})">
        <td>${new Date(it.created_at).toLocaleString()}</td>
        <td>${SCENARIO_ICON[it.scenario] || it.scenario || '-'}</td>
        <td>${appLabel} → ${cpLabel}</td>
        <td>${it.amount ?? '-'} ${it.currency_code || ''}</td>
        <td>${it.env === 'production' ? '🔴 prod' : '🧪 sandbox'}</td>
        <td>${chip}</td>
        <td style="font-family:monospace;font-size:11px" title="${tid}">${tid.length > 18 ? tid.slice(0, 18) + '…' : (tid || '-')}</td>
      </tr>
      <tr class="rec-detail-row" id="dash-detail-${i}" style="display:none"><td colspan="7"></td></tr>
    `;
  }).join('');
  box.innerHTML = `
    <div style="overflow-x:auto">
    <table class="rec-table">
      <thead><tr><th>时间</th><th>场景</th><th>发送方 → 受益人</th><th>金额</th><th>环境</th><th>结果</th><th>txnId</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    </div>`;
}

async function toggleDashDetail(i) {
  const row = g(`dash-detail-${i}`);
  if (!row) return;
  const isOpen = row.style.display !== 'none';
  document.querySelectorAll('.rec-detail-row').forEach(r => r.style.display = 'none');
  if (isOpen) return;
  row.style.display = '';
  const cell = row.querySelector('td');
  const record = _dashHistory[i];
  if (!record?.txn_id) {
    cell.innerHTML = '<div class="rec-detail-inner" style="color:#9ca3af;font-size:12px">该记录没有可查询的 txnId</div>';
    return;
  }
  cell.innerHTML = '<div class="rec-detail-inner">加载状态中...</div>';
  try {
    const qs = `env=${currentEnv}${dashCredQS()}`;
    const [statusResp, historyResp] = await Promise.all([
      api(`/api/tr/txns/${encodeURIComponent(record.txn_id)}/status?${qs}`),
      api(`/api/tr/txns/${encodeURIComponent(record.txn_id)}/status-history?${qs}`),
    ]);
    const status = statusResp.success ? statusResp.data : null;
    const histItems = historyResp.success ? (historyResp.data?.items || []) : [];
    const statusChipClass = status
      ? (status.reviewAnswer === 'GREEN' ? 'chip-ok'
        : status.reviewAnswer === 'RED' ? 'chip-er'
        : status.reviewStatus === 'onHold' ? 'chip-hold' : 'chip-x')
      : 'chip-x';
    const statusHtml = status ? `
      <div class="row" style="margin:0 0 10px;align-items:center">
        <span class="chip ${statusChipClass}">${status.reviewStatus || '未知'}${status.reviewAnswer ? ' · ' + status.reviewAnswer : ''}</span>
        <span style="font-size:11px;color:#9ca3af;margin-left:8px">kytTxnId: ${status.id}</span>
      </div>` : `<div class="info" style="margin:0 0 10px">未能获取最新状态（当前所选凭证/环境下可能查不到这笔记录）：${JSON.stringify(statusResp.error || statusResp)}</div>`;
    const tlHtml = histItems.length ? `<div class="tl">${histItems.map(it => {
      const dot = it.review_answer === 'GREEN' ? 'g' : it.review_answer === 'RED' ? 'r' : it.event_type === 'websdk_link' ? 'y' : 'b';
      const detail = [it.webhook_type, it.review_status, it.review_answer].filter(Boolean).join(' · ');
      return `<div class="tli"><span class="dot ${dot}"></span><span>[${new Date(it.created_at).toLocaleString()}] ${it.event_type}${detail ? ' — ' + detail : ''}</span></div>`;
    }).join('')}</div>` : '<div style="color:#9ca3af;font-size:12px">暂无状态记录历史</div>';
    cell.innerHTML = `<div class="rec-detail-inner">
      ${statusHtml}
      <div style="font-size:11px;font-weight:700;color:#6b7280;text-transform:uppercase;margin-bottom:6px">🕘 状态记录历史</div>
      ${tlHtml}
      <div class="row" style="margin-top:12px">
        <button type="button" class="btn g" style="font-size:11px;padding:5px 10px" onclick="event.stopPropagation();dashJumpToCompliance('${record.txn_id}')">↗ 前往「出金」页处理该交易</button>
      </div>
    </div>`;
  } catch (e) {
    cell.innerHTML = `<div class="rec-detail-inner"><div class="res show er"><pre>${e.message}</pre></div></div>`;
  }
}

// 跳转到「出金」页的 2.5 合规处理卡片，并回填 txnId，方便直接同意/拒绝/生成 WebSDK
// Jumps to the "Outbound" page's 2.5 compliance-handling card and backfills the txnId, so the
// user can directly approve/reject/generate a WebSDK link without retyping it
function dashJumpToCompliance(txnId) {
  const outBtn = document.querySelector('nav.sidebar button');
  if (outBtn) tab('out', outBtn);
  const input = g('tr-status-tid');
  if (input) input.value = txnId;
  // main（不是 window）才是真正的滚动容器——控制台外壳把 body 固定为 100vh/overflow:hidden，
  // 内容滚动全部发生在 .shell main 内部，window.scrollTo 在这里不会有任何效果
  // main (not window) is the actual scroll container — the console shell pins body to
  // 100vh/overflow:hidden, so all content scrolling happens inside .shell main; window.scrollTo
  // would be a no-op here
  document.querySelector('.shell main')?.scrollTo({ top: 0, behavior: 'smooth' });
}

// ── Sumsub 实时记录浏览（复用既有 GET /api/tr/txns，不新增后端）──────────
// Sumsub live record browsing (reuses the existing GET /api/tr/txns, no new backend)
async function browseLiveTxns() {
  const wallet = v('dash-lv-wallet');
  const dir = v('dash-lv-dir');
  const limit = v('dash-lv-limit') || 20;
  const box = g('dash-lv-list');
  box.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:16px;text-align:center">查询中...</div>';
  try {
    let path = `/api/tr/txns?env=${currentEnv}&limit=${limit}&offset=0${dashCredQS()}`;
    if (dir) path += `&direction=${dir}`;
    if (wallet) path += `&wallet=${encodeURIComponent(wallet)}`;
    const resp = await api(path);
    if (!resp.success) { box.innerHTML = `<div class="res show er"><pre>${JSON.stringify(resp.error || resp, null, 2)}</pre></div>`; return; }
    const items = resp.data?.list?.items || resp.data?.items || [];
    if (!items.length) { box.innerHTML = '<div style="color:#9ca3af;font-size:13px;padding:16px;text-align:center">无匹配记录</div>'; return; }
    box.innerHTML = `<div style="overflow-x:auto"><table class="rec-table"><thead><tr>
        <th>ID</th><th>方向</th><th>状态</th><th>结果</th><th>发送方钱包</th><th>受益人钱包</th><th>时间</th>
      </tr></thead><tbody>${items.map(it => `
        <tr>
          <td style="font-family:monospace;font-size:11px">${it.id || '-'}</td>
          <td>${it.direction || it.txnInfo?.direction || '-'}</td>
          <td>${it.review?.reviewStatus || '-'}</td>
          <td>${it.review?.reviewResult?.reviewAnswer || '-'}</td>
          <td style="font-family:monospace;font-size:11px">${it.applicantWalletAddress || it.txnInfo?.applicantWalletAddress || '-'}</td>
          <td style="font-family:monospace;font-size:11px">${it.counterpartyWalletAddress || it.txnInfo?.counterpartyWalletAddress || '-'}</td>
          <td>${it.txnDate ? new Date(it.txnDate).toLocaleString() : '-'}</td>
        </tr>`).join('')}</tbody></table></div>
      <details style="margin-top:10px"><summary style="cursor:pointer;font-size:12px;color:#4f6ef7">查看原始返回 JSON</summary><pre style="margin-top:8px;font-size:11px;white-space:pre-wrap;word-break:break-all">${JSON.stringify(resp.data, null, 2)}</pre></details>`;
  } catch (e) {
    box.innerHTML = `<div class="res show er"><pre>${e.message}</pre></div>`;
  }
}

// 用 addEventListener 而不是 window.onload=，避免覆盖 travel-rule.js 已经赋值的 window.onload
// （两个 <script> 都是普通同步脚本，travel-rule.js 先声明的 window.onload 必须保留）
// Uses addEventListener instead of window.onload= to avoid clobbering the window.onload already
// assigned by travel-rule.js (both <script> tags are plain synchronous scripts; the window.onload
// travel-rule.js declares first must be preserved)
window.addEventListener('load', () => {
  loadDashboard();
});
