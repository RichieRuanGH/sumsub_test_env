// Fireblocks ↔ Integral 上下分页面逻辑
// Fireblocks <-> Integral top-up/withdraw page logic

async function api(path, method = 'GET', body = null) {
  const opt = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) opt.body = JSON.stringify(body);
  const r = await fetch(path, opt);
  return r.json();
}

function show(id, data, type = 'ok') {
  const el = g(id);
  el.className = `res show ${type}`;
  el.innerHTML = `<pre>${JSON.stringify(data, null, 2)}</pre>`;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ══ 上分：入金审核队列 ═══════════════════════════════════

async function loadDeposits() {
  const status = v('dep-filter');
  const el = g('dep-list');
  el.innerHTML = '<div class="empty">加载中...</div>';
  try {
    const d = await api(`/api/balance-ops/deposits${status ? `?status=${encodeURIComponent(status)}` : ''}`);
    if (!d.success) { el.innerHTML = `<div class="empty">加载失败：${esc(d.error)}</div>`; return; }
    renderDeposits(d.data || []);
  } catch (e) {
    el.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
  }
}

const depBadge = (s) => `<span class="badge bd-${s === 'pending_review' ? 'pending' : s}">${s}</span>`;

function renderDeposits(list) {
  const el = g('dep-list');
  if (!list.length) { el.innerHTML = '<div class="empty">暂无记录</div>'; return; }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table>
      <thead><tr>
        <th>时间</th><th>Fireblocks 交易 ID</th><th>客户</th><th>Vault</th><th>接收地址</th>
        <th>金额</th><th>网络</th><th>备注</th><th>状态</th><th>操作</th>
      </tr></thead>
      <tbody>
        ${list.map(r => `
          <tr>
            <td class="mono">${new Date(r.created_at).toLocaleString()}</td>
            <td class="mono">${esc(r.fb_txn_id)}</td>
            <td>${r.integral_customer_label ? esc(r.integral_customer_label) : `<span class="muted">未匹配（${esc(r.customer_ref_id || '-')}）</span>`}</td>
            <td class="mono">${esc(r.vault_account_id || '-')}</td>
            <td class="mono">${esc(r.asset_address || '-')}</td>
            <td>${r.amount} ${esc(r.currency_code || '')}</td>
            <td>${esc(r.crypto_chain || '-')}</td>
            <td>${esc(r.memo || '-')}</td>
            <td>${depBadge(r.status)}${r.status === 'rejected' && r.reject_reason ? `<div class="muted">原因: ${esc(r.reject_reason)}</div>` : ''}</td>
            <td>${r.status === 'pending_review' ? `
              <button class="btn s sm" onclick="approveDeposit(${r.id})">✅ Approve</button>
              <button class="btn d sm" onclick="toggleRejectBox(${r.id})">❌ Reject</button>
              <div class="reject-box" id="rj-box-${r.id}">
                <input id="rj-reason-${r.id}" placeholder="拒绝原因（必填）" style="width:160px"/>
                <button class="btn d sm" onclick="rejectDeposit(${r.id})">提交</button>
              </div>
            ` : '<span class="muted">-</span>'}</td>
          </tr>`).join('')}
      </tbody>
    </table>
    </div>`;
}

function toggleRejectBox(id) {
  g(`rj-box-${id}`).classList.toggle('show');
}

async function approveDeposit(id) {
  if (!confirm('确认批准该笔入金？将调用 Integral 上账。')) return;
  try {
    const d = await api(`/api/balance-ops/deposits/${id}/approve`, 'POST', {});
    if (!d.success) return alert(`批准失败：${d.error}`);
    loadDeposits();
  } catch (e) { alert(`批准失败：${e.message}`); }
}

async function rejectDeposit(id) {
  const reason = v(`rj-reason-${id}`);
  if (!reason) return alert('请填写拒绝原因');
  try {
    const d = await api(`/api/balance-ops/deposits/${id}/reject`, 'POST', { reason });
    if (!d.success) return alert(`拒绝失败：${d.error}`);
    loadDeposits();
  } catch (e) { alert(`拒绝失败：${e.message}`); }
}

// ══ 下分：出金提现 ═══════════════════════════════════════

let _vaultOptions = []; // [{vaultId, vaultName, assetId, available}]

async function loadVaults() {
  const sel = g('w-vault');
  sel.innerHTML = '<option value="">加载中...</option>';
  try {
    const ws = v('w-ws');
    const d = await api(`/api/balance-ops/vaults${ws ? `?workspaceId=${encodeURIComponent(ws)}` : ''}`);
    if (!d.success) { sel.innerHTML = '<option value="">加载失败</option>'; return show('w-res', d, 'er'); }
    _vaultOptions = [];
    (d.data || []).forEach(acc => {
      (acc.assets || []).forEach(asset => {
        _vaultOptions.push({
          vaultId: acc.id, vaultName: acc.name || `Vault #${acc.id}`,
          assetId: asset.id, available: asset.available ?? asset.total ?? '0',
        });
      });
    });
    sel.innerHTML = '<option value="">— 请选择 —</option>'
      + _vaultOptions.map((o, i) => `<option value="${i}">${esc(o.vaultName)} (#${o.vaultId}) · ${esc(o.assetId)} · 可用 ${o.available}</option>`).join('');
  } catch (e) {
    sel.innerHTML = '<option value="">加载失败</option>';
    show('w-res', { error: e.message }, 'er');
  }
}

function onVaultSelect() { /* 选中值在提交时读取，无需额外处理 / value read at submit time, nothing extra needed here */ }

async function loadDestinationDirectory() {
  const sel = g('w-dest-select');
  try {
    const d = await api('/api/counterparties');
    if (!d.success) return;
    sel.innerHTML = '<option value="">— 手动输入 —</option>'
      + (d.data || []).map(c => `<option value="${esc(c.wallet_address)}">${esc(c.label || c.counterparty_info?.fullName || c.wallet_address)} · ${esc(c.wallet_address)}</option>`).join('');
  } catch { /* 地址簿加载失败不影响手动输入 / a failed directory load doesn't block manual entry */ }
}

function onDestSelect() {
  const val = v('w-dest-select');
  if (val) g('w-dest').value = val;
}

async function initiateWithdraw() {
  const idx = v('w-vault');
  if (idx === '') return alert('请选择来源 Vault / 资产');
  const opt = _vaultOptions[parseInt(idx)];
  const destinationAddress = v('w-dest');
  const amount = v('w-amt');
  if (!destinationAddress) return alert('请填写目标钱包地址');
  if (!amount || parseFloat(amount) <= 0) return alert('请填写有效金额');

  const body = {
    workspaceId: v('w-ws') || undefined,
    vaultAccountId: String(opt.vaultId),
    assetId: opt.assetId,
    destinationAddress,
    amount,
    memo: v('w-memo'),
    requestedBy: v('w-by') || undefined,
  };
  try {
    const d = await api('/api/balance-ops/withdrawals', 'POST', body);
    if (!d.success) return show('w-res', d, 'er');
    show('w-res', d.data, 'ok');
    openConfirmDialog(d.data);
    loadWithdrawals();
  } catch (e) {
    show('w-res', { error: e.message }, 'er');
  }
}

// ── 二次确认弹窗 ──────────────────────────────────────────

let _pendingConfirmId = null;

function openConfirmDialog(data) {
  _pendingConfirmId = data.request.id;
  const c = data.matchedCustomer;
  const bal = data.balanceInfo;
  const warnEl = g('confirm-warn');
  if (!c) {
    warnEl.style.display = 'block';
    warnEl.textContent = '⚠️ 未根据备注匹配到任何 Integral 客户映射——确认后仍会发起真实 Fireblocks 交易，但不会产生余额冻结/扣减记录。请确认这是预期行为，或先取消并在下方登记映射后重试。';
  } else if (bal?.stub) {
    warnEl.style.display = 'block';
    warnEl.textContent = '⚠️ Integral 尚未配置真实凭证，下方余额为占位测试值，非真实余额。';
  } else {
    warnEl.style.display = 'none';
  }

  g('confirm-fields').innerHTML = `
    <dt>请求 ID</dt><dd>#${data.request.id}</dd>
    <dt>Vault → 目标地址</dt><dd>${esc(data.request.vault_account_id)} → ${esc(data.request.destination_address)}</dd>
    <dt>资产 / 金额</dt><dd>${esc(data.request.asset_id)} ${data.request.amount}</dd>
    <dt>备注</dt><dd>${esc(data.request.memo || '-')}</dd>
    <dt>匹配客户</dt><dd>${c ? esc(c.label) + ' (' + esc(c.integral_customer_id) + ')' : '未匹配'}</dd>
    ${bal ? `<dt>可用余额</dt><dd>${bal.available} ${esc(c?.currency_code || '')}</dd>` : ''}
  `;
  g('confirm-overlay').classList.add('show');
}

function closeConfirmDialog() {
  g('confirm-overlay').classList.remove('show');
  _pendingConfirmId = null;
}

async function submitConfirmWithdraw() {
  if (!_pendingConfirmId) return;
  const btn = g('confirm-submit-btn');
  btn.disabled = true;
  try {
    const d = await api(`/api/balance-ops/withdrawals/${_pendingConfirmId}/confirm`, 'POST', { confirmedBy: v('w-by') || undefined });
    if (!d.success) { alert(`确认失败：${d.error}`); btn.disabled = false; return; }
    closeConfirmDialog();
    loadWithdrawals();
  } catch (e) {
    alert(`确认失败：${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

async function cancelWithdrawRequest(id) {
  if (!confirm('确认取消该出金请求？已产生的冻结会被释放。')) return;
  try {
    const d = await api(`/api/balance-ops/withdrawals/${id}/cancel`, 'POST', {});
    if (!d.success) return alert(`取消失败：${d.error}`);
    loadWithdrawals();
  } catch (e) { alert(`取消失败：${e.message}`); }
}

const wdBadge = (s) => `<span class="badge bd-${s}">${s}</span>`;

async function loadWithdrawals() {
  const status = v('wd-filter');
  const el = g('wd-list');
  el.innerHTML = '<div class="empty">加载中...</div>';
  try {
    const d = await api(`/api/balance-ops/withdrawals${status ? `?status=${encodeURIComponent(status)}` : ''}`);
    if (!d.success) { el.innerHTML = `<div class="empty">加载失败：${esc(d.error)}</div>`; return; }
    renderWithdrawals(d.data || []);
  } catch (e) {
    el.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
  }
}

function renderWithdrawals(list) {
  const el = g('wd-list');
  if (!list.length) { el.innerHTML = '<div class="empty">暂无记录</div>'; return; }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table>
      <thead><tr>
        <th>时间</th><th>ID</th><th>客户</th><th>Vault → 地址</th><th>金额</th><th>备注</th>
        <th>状态</th><th>Fireblocks 交易 ID</th><th>操作</th>
      </tr></thead>
      <tbody>
        ${list.map(r => `
          <tr>
            <td class="mono">${new Date(r.created_at).toLocaleString()}</td>
            <td>#${r.id}</td>
            <td>${r.integral_customer_label ? esc(r.integral_customer_label) : '<span class="muted">未匹配</span>'}</td>
            <td class="mono">${esc(r.vault_account_id)} → ${esc(r.destination_address)}</td>
            <td>${r.amount} ${esc(r.asset_id)}</td>
            <td>${esc(r.memo || '-')}</td>
            <td>${wdBadge(r.status)}${r.error_message ? `<div class="muted">${esc(r.error_message)}</div>` : ''}</td>
            <td class="mono">${esc(r.fb_txn_id || '-')}</td>
            <td>${['pending_confirm', 'holding'].includes(r.status) ? `<button class="btn d sm" onclick="cancelWithdrawRequest(${r.id})">取消</button>` : '<span class="muted">-</span>'}</td>
          </tr>`).join('')}
      </tbody>
    </table>
    </div>`;
}

// ══ Integral 客户映射（占位） ═════════════════════════════

async function loadIntegralCustomers() {
  const el = g('ic-list');
  try {
    const d = await api('/api/balance-ops/integral-customers');
    if (!d.success) { el.innerHTML = `<div class="empty">加载失败：${esc(d.error)}</div>`; return; }
    renderIntegralCustomers(d.data || []);
  } catch (e) {
    el.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
  }
}

function renderIntegralCustomers(list) {
  const el = g('ic-list');
  if (!list.length) { el.innerHTML = '<div class="empty">尚未登记任何映射</div>'; return; }
  el.innerHTML = `
    <div style="overflow-x:auto">
    <table>
      <thead><tr>
        <th>标签</th><th>Integral 客户 ID</th><th>入金匹配 (Workspace/Vault/地址)</th><th>出金 memo 规则</th><th>币种</th><th>操作</th>
      </tr></thead>
      <tbody>
        ${list.map(c => `
          <tr>
            <td>${esc(c.label)}</td>
            <td class="mono">${esc(c.integral_customer_id)}</td>
            <td class="mono">${esc(c.fireblocks_workspace_id || '-')} / ${esc(c.fireblocks_vault_account_id || '-')} / ${esc(c.fireblocks_address || '-')}</td>
            <td class="mono">${esc(c.memo_pattern || '-')}</td>
            <td>${esc(c.currency_code || '-')}</td>
            <td><button class="btn d sm" onclick="deleteIntegralCustomer(${c.id})">删除</button></td>
          </tr>`).join('')}
      </tbody>
    </table>
    </div>`;
}

async function createIntegralCustomer() {
  const body = {
    label: v('ic-label'), integralCustomerId: v('ic-cid'), currencyCode: v('ic-cur') || undefined,
    fireblocksWorkspaceId: v('ic-ws') || undefined, fireblocksVaultAccountId: v('ic-vault') || undefined,
    fireblocksAddress: v('ic-addr') || undefined, memoPattern: v('ic-memo') || undefined,
  };
  if (!body.label || !body.integralCustomerId) return alert('标签和 Integral 客户 ID 为必填');
  try {
    const d = await api('/api/balance-ops/integral-customers', 'POST', body);
    show('ic-res', d, d.success ? 'ok' : 'er');
    if (d.success) loadIntegralCustomers();
  } catch (e) {
    show('ic-res', { error: e.message }, 'er');
  }
}

async function deleteIntegralCustomer(id) {
  if (!confirm('确认删除该映射？')) return;
  try {
    const d = await api(`/api/balance-ops/integral-customers/${id}`, 'DELETE');
    if (!d.success) return alert(`删除失败：${d.error}`);
    loadIntegralCustomers();
  } catch (e) { alert(`删除失败：${e.message}`); }
}

// ══ 初始化 ════════════════════════════════════════════════

window.addEventListener('DOMContentLoaded', () => {
  loadDeposits();
  loadVaults();
  loadDestinationDirectory();
  loadWithdrawals();
  loadIntegralCustomers();
});
