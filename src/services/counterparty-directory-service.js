'use strict';
/**
 * 交易对手地址簿服务：手动维护的对手方身份 + 钱包地址 + 所属 Workspace + 关联本公司客户，
 * 供出/入金各手动表单下拉选择、自动填充。纯本地表 CRUD，不涉及任何 Sumsub API 调用，
 * 因此不像 company-client-service.js 那样需要 persistence/business-logic 两层拆分，
 * 单文件即可（与 vasp-directory-service.js、wallet-address-service.js 的简单封装风格一致）。
 *
 * Counterparty address book service: manually maintained counterparty identity + wallet address +
 * owning Workspace + linked company client, for the outbound/inbound manual forms to select from
 * a dropdown and auto-fill. Pure local-table CRUD with no Sumsub API calls involved, so unlike
 * company-client-service.js it doesn't need a persistence/business-logic split — a single file is
 * enough (matching the simple wrapping style of vasp-directory-service.js / wallet-address-service.js).
 */
const dbClient = require('./db-client');
const requestContext = require('./sumsub-request-context');

const COLUMNS = `id, label, counterparty_type, counterparty_info, ceo_info, wallet_address,
  currency_code, crypto_chain, vasp_internal_id, fireblocks_workspace_id, company_client_id, env,
  client_id, notes, source, applicant_id, sender_wallet_address, wallet_id, manually_edited,
  external_user_id, client_notify_email, status, conflict_entry_id,
  inbound_notice_sent_at, inbound_reminder_sent_at, created_at, updated_at`;

// 人工编辑时这些字段有实际改动才算"人工修改过"（manually_edited）——正是白名单同步会覆盖的字段
// + counterparty_type；仅改 company_client_id（关联本公司客户）不算。
// A manual edit counts as "manually edited" only when one of these fields actually changes — the
// fields the whitelist sync would overwrite, plus counterparty_type; changing company_client_id
// alone (linking a company client) doesn't count.
const MANUAL_EDIT_TRACKED_COLUMNS = new Set([
  'label', 'counterparty_type', 'counterparty_info', 'crypto_chain', 'fireblocks_workspace_id',
  'external_user_id',
]);

/**
 * 校验并规整可选的 CEO 信息（仅 company 类型的对手方有意义）。未填直接返回 null，
 * 跳过整个 CEO 字段（选填）；一旦填了 firstName/lastName 中任意一个就要求两者都填。
 * nameType 固定写死为 "birthName"，不接受调用方传入的其它值。
 *
 * Validates and normalizes the optional CEO info (only meaningful for company-type
 * counterparties). Returns null outright when omitted — the whole CEO field is optional; once
 * either firstName/lastName is provided, both are required. nameType is hardcoded to "birthName",
 * never accepting any other caller-supplied value.
 */
function buildCeoInfo(ceo) {
  if (!ceo || (!ceo.firstName && !ceo.lastName)) return null;
  if (!ceo.firstName || !ceo.lastName) throw new Error('ceo.firstName/lastName 需同时填写（或都不填）/ ceo.firstName/lastName must both be provided (or both omitted)');
  return {
    firstName: ceo.firstName,
    firstNameEn: ceo.firstNameEn || ceo.firstName,
    lastName: ceo.lastName,
    lastNameEn: ceo.lastNameEn || ceo.lastName,
    nameType: 'birthName',
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 规整 client_notify_email：空值 → null；非空做基础格式校验，避免拼错的地址存进去、要等真正发信
 * 失败才发现。
 * Normalizes client_notify_email: empty -> null; a non-empty value gets a basic format check so a
 * mistyped address is caught at save time rather than when a real send later fails.
 */
function normalizeClientNotifyEmail(email) {
  const v = (email || '').trim();
  if (!v) return null;
  if (!EMAIL_RE.test(v)) throw new Error('clientNotifyEmail 邮箱格式不正确 / clientNotifyEmail is not a valid email address');
  return v;
}

// 'superseded'：同 workspace 内与旧条目冲突的新白名单条目，客户在确认页处理后被舍弃的条目留下的墓碑（选「保留现有」时是新条目，选「使用最新」时是旧条目）
// （不参与任何匹配；见 docker/migrations/045_counterparty_directory_conflict.sql）
// 'superseded': the tombstone left by the entry retired after the client's choice on the confirm page for a
// conflict in the same workspace (the new entry on "keep existing", the old entry on "use the latest"); takes
// part in no matching; see docker/migrations/045_counterparty_directory_conflict.sql)
const STATUSES = new Set(['active', 'pending', 'superseded']);

/**
 * 钱包地址匹配的 SQL 片段：精确相等，或——0x 开头的 EVM 地址——忽略大小写相等（checksum 大小写写法不同
 * 不应该匹配不上）。其它链的地址大小写有意义，仍然只做精确比较。p 是参数占位符（如 '$1'）。
 * SQL fragment for wallet-address matching: exact equality, or — for 0x-prefixed EVM addresses —
 * case-insensitive equality (a different checksum casing must not cause a miss). Addresses on other
 * chains are case-sensitive and still compared exactly. p is the parameter placeholder (e.g. '$1').
 */
const addrMatch = (p) => `(wallet_address = ${p} OR (${p}::VARCHAR ILIKE '0x%' AND lower(wallet_address) = lower(${p}::VARCHAR)))`;

/** 规整 status：只接受 'active' | 'pending'，其它/空值 → 'active'（与表默认值一致）
 *  Normalizes status: only 'active' | 'pending' accepted; anything else/empty -> 'active' (the column default) */
function normalizeStatus(status) {
  return STATUSES.has(status) ? status : 'active';
}

async function createEntry({
  label, counterpartyType, counterpartyInfo, ceo, walletAddress, currencyCode, cryptoChain,
  vaspInternalId, fireblocksWorkspaceId, companyClientId, env, notes, externalUserId, clientNotifyEmail, status,
}) {
  if (!walletAddress) throw new Error('walletAddress is required');
  const notifyEmail = normalizeClientNotifyEmail(clientNotifyEmail);
  const ceoInfo = buildCeoInfo(ceo);
  // 打上当前请求所属的租户 clientId（见 sumsub-request-context.js）——未处于任何
  // runWithClientId() 包裹中时（单租户部署的常态）为 null，与此前行为完全一致；命中时供
  // findEntryByWallet()/findVerifiedProfile() 做租户隔离匹配，避免 A 租户手动录入的身份被
  // B 租户的出/入金自动化误用（2026-08-08 修复，见 docker/init_counterparty_directory_client_id.sql）。
  // Tags the entry with the current request's tenant clientId (see sumsub-request-context.js) —
  // null when not inside any runWithClientId() wrapping (the common case for single-tenant
  // deployments), unchanged from prior behavior; when present, used by
  // findEntryByWallet()/findVerifiedProfile() for tenant-isolated matching, preventing an identity
  // manually entered by Tenant A from being mistakenly used by Tenant B's outbound/inbound
  // automation (fixed 2026-08-08, see docker/init_counterparty_directory_client_id.sql).
  const clientId = requestContext.getCurrentClientId();
  const result = await dbClient.query(
    `INSERT INTO travel_rule_counterparty_directory
       (label, counterparty_type, counterparty_info, ceo_info, wallet_address, currency_code,
        crypto_chain, vasp_internal_id, fireblocks_workspace_id, company_client_id, env, client_id, notes,
        external_user_id, client_notify_email, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     RETURNING ${COLUMNS}`,
    [
      label || null,
      counterpartyType === 'company' ? 'company' : 'individual',
      JSON.stringify(counterpartyInfo || {}),
      ceoInfo ? JSON.stringify(ceoInfo) : null,
      walletAddress,
      currencyCode || null,
      cryptoChain || null,
      vaspInternalId || null,
      fireblocksWorkspaceId || null,
      companyClientId || null,
      env || 'sandbox',
      clientId || null,
      notes || null,
      externalUserId || null,
      notifyEmail,
      normalizeStatus(status),
    ]
  );
  return result.rows[0];
}

/**
 * 未传 page 时：保持原有"一次性返回全量数组（受 limit 上限约束）"的行为不变，供页面里各处
 * 下拉框（出金 Step1/入金检查的"从地址簿选择"、company_client 选择器等）复用，这些场景需要
 * 一次拿到完整候选列表，不适合分页。
 * 传了 page 时：走分页查询，返回 { items, total, page, pageSize }，供"📋 已录入的对手方"
 * 列表页使用（每页 20 条，与 fireblocks-vault-address-service.js 的 list() 分页模式一致）。
 *
 * When page is omitted: preserves the original "return the full array in one shot (capped by
 * limit)" behavior unchanged, reused by the page's various dropdowns (the "select from directory"
 * pickers in Outbound Step 1 / Inbound Check, the company_client selector, etc.) — these need the
 * complete candidate list in one go and aren't a good fit for pagination.
 * When page is given: runs a paginated query, returning { items, total, page, pageSize }, used by
 * the "📋 Entered Counterparties" list page (20 per page, matching the same pagination pattern as
 * list() in fireblocks-vault-address-service.js).
 */
async function listEntries({ workspaceId, companyClientId, type, env, q, status, limit = 200, page, pageSize } = {}) {
  const conditions = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };

  if (workspaceId)     conditions.push(`fireblocks_workspace_id = ${push(workspaceId)}`);
  if (companyClientId) conditions.push(`company_client_id = ${push(companyClientId)}`);
  if (type)            conditions.push(`counterparty_type = ${push(type)}`);
  if (env)             conditions.push(`env = ${push(env)}`);
  // status：不传 → 只返回已确认（active）——各手动表单下拉框和旧列表页都走这个默认值，待确认条目
  // 身份信息为空，不应出现在里面；'all' → 不过滤（「已录入对手方」新页面用）；'pending' → 只看待确认。
  // status: omitted -> only confirmed (active) rows — the manual forms' dropdowns and the legacy list
  // page all rely on this default, since pending rows carry no identity and must not show up there;
  // 'all' -> no filter (used by the new "Entered Counterparties" page); 'pending' -> pending only.
  // 'all' = 已确认 + 待确认（不含已替代/舍弃的墓碑；要看墓碑就显式传 status=superseded）
  // 'all' = confirmed + pending (excludes superseded tombstones; pass status=superseded to see those)
  // 'issue' = 有冲突 / 重复需要处理的待确认条目（conflict_entry_id 不为空）：既包括 webhook 冲突里等客户选择的，
  // 也包括全量同步后出现的重复记录（没有确认请求，等管理员处理）
  // 'issue' = Pending entries with a conflict / duplicate to deal with (conflict_entry_id set): both the
  // webhook conflicts awaiting the client's choice and the duplicates that appear after a full sync (which
  // have no confirm request and await an admin)
  if (status === 'issue') conditions.push(`status = 'pending' AND conflict_entry_id IS NOT NULL`);
  else if (status === 'all') conditions.push(`status IN ('active', 'pending')`);
  else conditions.push(`status = ${push(STATUSES.has(status) ? status : 'active')}`);
  if (q) {
    const p = push(`%${q}%`);
    conditions.push(`(label ILIKE ${p} OR wallet_address ILIKE ${p} OR counterparty_info::text ILIKE ${p})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  // has_confirm_request：这条条目有没有发出过客户确认请求——管理页据此区分「等客户选择」和「等管理员处理」
  // has_confirm_request: whether a client confirm request was ever issued for the entry — the management page
  // uses it to tell "awaiting the client" from "awaiting an admin"
  const listSelect = `${COLUMNS}, EXISTS (SELECT 1 FROM counterparty_confirm_requests r WHERE r.entry_id = travel_rule_counterparty_directory.id) AS has_confirm_request`;

  if (page) {
    const safePage     = Math.max(parseInt(page) || 1, 1);
    const safePageSize = Math.min(Math.max(parseInt(pageSize) || 20, 1), 200);
    if (!dbClient.isConfigured()) return { items: [], total: 0, page: safePage, pageSize: safePageSize };
    try {
      const countResult = await dbClient.query(
        `SELECT COUNT(*) FROM travel_rule_counterparty_directory ${where}`, params
      );
      const total = parseInt(countResult.rows[0].count, 10);
      const listParams = [...params, safePageSize, (safePage - 1) * safePageSize];
      const result = await dbClient.query(
        `SELECT ${listSelect} FROM travel_rule_counterparty_directory ${where}
         ORDER BY updated_at DESC LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return { items: result.rows, total, page: safePage, pageSize: safePageSize };
    } catch (e) {
      console.warn('[Counterparty Directory] 分页查询失败:', e.message);
      return { items: [], total: 0, page: safePage, pageSize: safePageSize };
    }
  }

  if (!dbClient.isConfigured()) return [];
  const safeLimit = Math.min(Math.max(parseInt(limit) || 200, 1), 500);
  try {
    const result = await dbClient.query(
      `SELECT ${listSelect} FROM travel_rule_counterparty_directory ${where} ORDER BY updated_at DESC LIMIT ${push(safeLimit)}`,
      params
    );
    return result.rows;
  } catch (e) {
    console.warn('[Counterparty Directory] 查询列表失败:', e.message);
    return [];
  }
}

async function getEntry(id) {
  const result = await dbClient.query(
    `SELECT ${COLUMNS} FROM travel_rule_counterparty_directory WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

/**
 * options.markManual：由编辑路由（PATCH /api/counterparties/:id）传入。MANUAL_EDIT_TRACKED_COLUMNS
 * 里任一字段与库中旧值不同时，把 manually_edited 置为 TRUE（只置位、不清除），之后
 * upsertFromWhitelist() 不再覆盖这条记录。表单每次保存都会带上全部字段，所以按"值是否真的变了"
 * 判断，而不是"请求里有没有这个字段"。内部调用（如白名单 asset.added 自动关联）不传，不影响标记。
 *
 * options.markManual: passed by the edit route (PATCH /api/counterparties/:id). When any
 * MANUAL_EDIT_TRACKED_COLUMNS field differs from its stored value, sets manually_edited to TRUE
 * (set-only, never cleared), so upsertFromWhitelist() no longer overwrites this row. The form sends
 * every field on each save, so this checks "did the value actually change", not "was the field in
 * the request". Internal callers (e.g. the whitelist asset.added auto-link) omit it and leave the
 * flag untouched.
 */
async function updateEntry(id, patch = {}, { markManual = false } = {}) {
  const fields = [];
  const params = [id];
  const changedChecks = [];
  const push = (col, val) => {
    params.push(val);
    fields.push(`${col} = $${params.length}`);
    if (MANUAL_EDIT_TRACKED_COLUMNS.has(col)) {
      // 比较用单独的参数：同一个 $n 同时出现在 `col = $n` 和 `col IS DISTINCT FROM $n` 里时，
      // Postgres 会推断出不一致的类型（varchar vs text）而报 42P08
      // A separate parameter for the comparison: reusing one $n in both `col = $n` and
      // `col IS DISTINCT FROM $n` makes Postgres deduce inconsistent types (varchar vs text), 42P08
      params.push(val);
      const cast = col === 'counterparty_info' ? '::jsonb' : '';
      changedChecks.push(`${col} IS DISTINCT FROM $${params.length}${cast}`);
    }
  };

  if (patch.label !== undefined)                 push('label', patch.label || null);
  if (patch.counterpartyType !== undefined)      push('counterparty_type', patch.counterpartyType === 'company' ? 'company' : 'individual');
  if (patch.counterpartyInfo !== undefined)      push('counterparty_info', JSON.stringify(patch.counterpartyInfo || {}));
  if (patch.ceo !== undefined)                   { const ceoInfo = buildCeoInfo(patch.ceo); push('ceo_info', ceoInfo ? JSON.stringify(ceoInfo) : null); }
  if (patch.walletAddress !== undefined)         push('wallet_address', patch.walletAddress);
  if (patch.currencyCode !== undefined)          push('currency_code', patch.currencyCode || null);
  if (patch.cryptoChain !== undefined)           push('crypto_chain', patch.cryptoChain || null);
  if (patch.vaspInternalId !== undefined)        push('vasp_internal_id', patch.vaspInternalId || null);
  // 纳入 MANUAL_EDIT_TRACKED_COLUMNS：钱包名 "…-COM-名称_externalUserId" 里能带这个值，白名单同步
  // 会自己写它（见 upsertFromWhitelist），所以运营手工改过之后同样需要保护，不再被同步覆盖。
  // In MANUAL_EDIT_TRACKED_COLUMNS: the wallet name can carry this value
  // ("…-COM-Name_externalUserId") and the whitelist sync writes it itself (see
  // upsertFromWhitelist), so a staff edit needs the same protection from being overwritten.
  if (patch.externalUserId !== undefined)        push('external_user_id', patch.externalUserId || null);
  if (patch.fireblocksWorkspaceId !== undefined) push('fireblocks_workspace_id', patch.fireblocksWorkspaceId || null);
  if (patch.companyClientId !== undefined)       push('company_client_id', patch.companyClientId || null);
  if (patch.notes !== undefined)                 push('notes', patch.notes || null);
  // 不纳入 MANUAL_EDIT_TRACKED_COLUMNS：白名单同步本来就不写这一列，无需靠 manually_edited 保护
  // Not in MANUAL_EDIT_TRACKED_COLUMNS: the whitelist sync never writes this column, so it needs no
  // manually_edited protection
  if (patch.status !== undefined && STATUSES.has(patch.status)) push('status', patch.status);
  if (patch.clientNotifyEmail !== undefined)     push('client_notify_email', normalizeClientNotifyEmail(patch.clientNotifyEmail));
  if (!fields.length) return getEntry(id);
  if (markManual && changedChecks.length) {
    fields.push(`manually_edited = manually_edited OR (${changedChecks.join(' OR ')})`);
  }
  fields.push('updated_at = NOW()');

  const result = await dbClient.query(
    `UPDATE travel_rule_counterparty_directory SET ${fields.join(', ')} WHERE id = $1 RETURNING ${COLUMNS}`,
    params
  );
  return result.rows[0] || null;
}

async function deleteEntry(id) {
  await dbClient.query(`DELETE FROM travel_rule_counterparty_directory WHERE id = $1`, [id]);
}

/**
 * 按钱包地址 + env 查找地址簿条目，最多一条。自 source 字段引入后，同一 (wallet_address, env)
 * 可能对应多条记录（1条人工 manual + N 条不同 applicant 各自捕获的 sumsub_verified + N 条按
 * 资产分别同步的 whitelist——同一链上地址常按不同资产/链各自加白，2026-08-17 起地址簿去重
 * 索引把 currency_code 也纳入，不再把它们合并成一条、互相覆盖，见
 * docker/init_counterparty_directory_asset_dedup.sql），按 source='manual' 优先、其次按更新
 * 时间新的优先排序取第一条——manual 条目是运营主动维护、代表这个钱包的"канonical"身份，优先级
 * 理应高于某一次自动捕获的、绑定特定 applicant 的记录。
 * 传 { excludeSumsubVerified: true } 时排除 source='sumsub_verified'，只保留 'manual' 和
 * 'whitelist'（出金全自动流程按 applicantId 精确匹配 sumsub_verified 未命中后的兜底场景专用，
 * 见 findVerifiedProfile 的调用方——这一步绝不能把"另一个 applicant 那次自动捕获、与本次交易
 * 无关"的 sumsub_verified 记录当成兜底数据使用；'manual'（人工在地址簿录入）和 'whitelist'
 * （Fireblocks 白名单自动同步）都属于"未经 Sumsub 验证但已被主动确认/加白"的同一信任档次，
 * 2026-08-17 之前这里错写成只认 'manual'，导致白名单里已经关联好的对手方钱包一直命不中，
 * 被迫降级走 WebSDK 人工补全，用户已确认将两者一并纳入兜底范围）。
 * 传 { currencyCode } 时优先匹配同资产的行（ORDER BY 优先级，不是硬过滤条件——地址对上但资产
 * 对不上时仍然返回，因为受益人真实身份/VASP 通常与具体资产无关，宁可给一个不完全精确匹配的
 * 兜底结果，也不要在同一地址明明已有身份数据时因为资产没对上就直接判定"未登记"，白白损失自动化
 * 覆盖率）；不传时（如白名单 asset.added 自动绑定检查场景，需要判断"这个地址不管哪个资产是否
 * 已经关联过本公司客户"）该条件退化为对所有资产一视同仁，改由 `company_client_id IS NOT NULL`
 * 这个 ORDER BY 子句把"已绑定"的行排到前面，保证换一个资产同步同一地址时不会漏判已有绑定。
 * 供入金自动化流程调用：来账的发送方地址命中地址簿时，直接复用已登记的对手方身份
 * （姓名/公司名 + VASP internalId），不要求该条目关联本公司客户（company_client_id 可为空）。
 * 数据库不可用/查询失败时返回 null（等价于"未命中"），绝不抛出——避免打断 Fireblocks webhook 处理链路。
 *
 * Looks up a directory entry by wallet address + env, at most one row. Since the source column was
 * introduced, the same (wallet_address, env) may now match multiple rows (a manual entry, N
 * sumsub_verified entries each captured for a different applicant, and N whitelist entries synced
 * per-asset — the same on-chain address is commonly whitelisted separately across multiple
 * assets/chains, and as of 2026-08-17 the directory's dedup index folds in currency_code so these
 * no longer collapse into one overwriting row, see
 * docker/init_counterparty_directory_asset_dedup.sql); ordered with source='manual' first, then
 * most-recently-updated — a manual entry is actively curated by staff and represents the
 * "canonical" identity for that wallet, which should outrank a whitelist-synced or any single
 * applicant's auto-captured record. Pass { excludeSumsubVerified: true } to exclude
 * source='sumsub_verified', keeping 'manual' and 'whitelist' both eligible (used specifically by the
 * outbound fully-automated flow's fallback after an exact applicantId match on a sumsub_verified
 * profile misses — see the callers of findVerifiedProfile: that fallback must never treat "another
 * applicant's unrelated auto-captured record for this transaction" as fallback data; 'manual'
 * (staff-entered) and 'whitelist' (Fireblocks whitelist auto-sync) both sit at the same "unverified
 * by Sumsub but actively confirmed/whitelisted" trust tier, so both are appropriate as an unverified
 * fallback — prior to 2026-08-17 this incorrectly restricted to 'manual' only, causing an
 * already-whitelisted counterparty wallet to never match here and get needlessly downgraded to the
 * WebSDK manual-completion path). Pass { currencyCode } to prefer a same-asset row via ORDER BY —
 * not a hard filter: an address match with no matching asset still returns something, since a
 * counterparty's real identity/VASP is normally asset-independent, and it's better to return an
 * imperfect fallback than to declare "unregistered" and lose automation coverage just because the
 * exact asset hasn't been synced/entered yet; omitting it (e.g. the whitelist asset.added
 * auto-bind-check scenario, which needs to know "is this address — any asset — already linked to a
 * company client") degrades to treating every asset equally, with the `company_client_id IS NOT
 * NULL` ORDER BY clause instead surfacing an already-bound row first, so syncing the same address
 * under a different asset never misses an existing binding.
 * Called by the inbound automation flow: when an incoming deposit's sender address matches an entry
 * in the directory, its already-registered counterparty identity (name/company name + VASP
 * internalId) is reused directly — the entry does NOT need to be linked to a registered company
 * client (company_client_id may be null). Returns null when the database is unavailable/the query
 * fails (equivalent to "no match") — never throws, to avoid breaking the Fireblocks webhook
 * processing chain.
 *
 * 2026-08-08 加入租户隔离：当前请求处于某个 clientId 上下文时（见 sumsub-request-context.js），
 * 只匹配 client_id 等于当前租户或为 NULL（历史/未打标数据，视为仍可用的兜底）的行，排除属于
 * 其它租户的行——避免 A 租户手动录入的身份被 B 租户的自动化匹配到。当前请求没有 clientId
 * 上下文时（单租户部署的常态）该条件退化为恒真，行为与此前完全一致。命中当前租户的行在
 * ORDER BY 里优先于同名但未打标的行。
 *
 * 2026-08-08 added tenant isolation: when the current request is inside a clientId context (see
 * sumsub-request-context.js), only matches rows whose client_id equals the current tenant or is
 * NULL (historical/untagged data, still treated as an eligible fallback), excluding rows belonging
 * to other tenants — preventing an identity manually entered by Tenant A from being matched by
 * Tenant B's automation. When the current request has no clientId context (the common case for
 * single-tenant deployments), this condition degrades to always-true, unchanged from prior
 * behavior. A row matching the current tenant is ranked ahead of an otherwise-identical untagged row.
 */
/**
 * 排序偏好补充（2026-10-21）：
 *   - 新增 workspaceId 选项：交易所属 workspace 的记录优先。和币种一样只是排序偏好、不是过滤条件——
 *     没有 workspace 的人工条目、别的 workspace 的记录仍然可以命中，不损失自动化覆盖率。
 *     优先级：租户匹配 > workspace 匹配 > 币种匹配 > 已关联本公司客户 > 人工条目 > 更新时间新。
 *   - 修复排序里 NULL 的位置：`(列 = 值) DESC` 遇到 NULL 会排在最前（Postgres 里 DESC 默认 NULLS FIRST），
 *     所以此前"没打租户标签 / 没填币种"的记录反而压过了真正匹配的记录，与上面注释的意图相反。现在统一
 *     用 COALESCE(..., FALSE)，NULL 视为"不匹配"。
 * Ordering notes (2026-10-21):
 *   - New workspaceId option: a record in the transaction's own workspace ranks first. Like currency it is
 *     only an ordering preference, not a filter — manual entries with no workspace and records from other
 *     workspaces can still match, so automation coverage is not lost. Priority: tenant match > workspace
 *     match > currency match > linked company client > manual entry > most recently updated.
 *   - Fixed where NULL sorts: `(column = value) DESC` puts NULL first (DESC defaults to NULLS FIRST in
 *     Postgres), so rows with no tenant tag / no currency used to outrank genuinely matching ones — the
 *     opposite of the intent described above. Every term now uses COALESCE(..., FALSE), NULL meaning "no match".
 */
async function findEntryByWallet(walletAddress, env, { excludeSumsubVerified = false, currencyCode = null, requireClientNotifyEmail = false, workspaceId = null, sameWorkspaceOnly = false } = {}) {
  if (!dbClient.isConfigured() || !walletAddress) return null;
  try {
    const clientId = requestContext.getCurrentClientId();
    // requireClientNotifyEmail：只在填了 client_notify_email 的行里挑（钱包归属确认邮件找收件人用）。
    // 同一地址常有多条（manual / whitelist / 按资产分开），邮箱往往只填在其中一条上，所以必须
    // 在 SQL 里过滤，而不是先取"最优先"的一条再看它有没有邮箱。
    // requireClientNotifyEmail: only picks among rows that have client_notify_email filled in (used to
    // find the recipient for wallet-ownership confirmation emails). The same address commonly has
    // several rows (manual / whitelist / per-asset) with the email filled on just one of them, so
    // this must filter in SQL rather than take the top-ranked row and then check it for an email.
    // status='active'：待确认条目不参与任何扫描匹配（入金 Step 0b、出金场景1回退、onHold 邮件查找、
    // 白名单自动关联检查都经过这里）
    // status='active': pending entries take part in no scan/match (inbound Step 0b, outbound
    // Scenario 1's fallback, the onHold email lookup and the whitelist auto-link check all go through here)
    const sourceClause = `AND status = 'active'` + (excludeSumsubVerified ? ` AND source != 'sumsub_verified'` : '')
      + (requireClientNotifyEmail ? ` AND client_notify_email IS NOT NULL AND client_notify_email <> ''` : '')
      // sameWorkspaceOnly：硬过滤到「同一 workspace 或没有 workspace（全局人工条目）」——用于"这个 workspace 里
      // 这个地址有没有人填过邮箱"这类按 workspace 独立判断的场景；匹配识别对手方身份仍然只用软偏好
      // sameWorkspaceOnly: a hard filter to "the same workspace or no workspace (global manual entries)" — for
      // per-workspace questions like "has anyone filled an email for this address in this workspace"; identifying
      // a counterparty for matching still only uses the soft preference
      + (sameWorkspaceOnly && workspaceId ? ` AND (fireblocks_workspace_id = $5::VARCHAR OR fireblocks_workspace_id IS NULL)` : '');
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_counterparty_directory
        WHERE ${addrMatch('$1')} AND env = $2
          AND ($3::VARCHAR IS NULL OR client_id = $3 OR client_id IS NULL)
          ${sourceClause}
        ORDER BY COALESCE(client_id = $3, FALSE) DESC, COALESCE(fireblocks_workspace_id = $5::VARCHAR, FALSE) DESC,
                 COALESCE(currency_code = $4, FALSE) DESC,
                 (company_client_id IS NOT NULL) DESC, (source = 'manual') DESC, updated_at DESC
        LIMIT 1`,
      [walletAddress, env || 'sandbox', clientId || null, currencyCode || null, workspaceId || null]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn('[Counterparty Directory] findEntryByWallet 查询失败:', e.message);
    return null;
  }
}

/**
 * 钱包归属确认邮件对手方收件人的称呼：公司用公司全称，个人用 firstName（不拼姓，邮件开头
 * "Dear {name}," 只称呼名）。取不到时返回 undefined，邮件模板退回 "Customer"。
 * The greeting name for the counterparty recipient of a wallet-ownership confirmation email: the
 * company's full name for a company, the firstName alone for an individual (the email opens
 * "Dear {name},", first name only). Returns undefined when unavailable, and the email template falls
 * back to "Customer".
 */
function counterpartyGreetingName(entry) {
  const info = entry?.counterparty_info || {};
  const name = entry?.counterparty_type === 'company' ? info.fullName : info.firstName;
  return (name || '').trim() || undefined;
}

/**
 * 按 (applicantId, walletAddress, env) 精确查找已被 Sumsub 验证过的自动捕获档案
 * （source='sumsub_verified'）。取代原 counterparty-profile-service.js 的 findProfile()，
 * 查询范围和精确匹配语义完全一致（合并进本表前 travel_rule_counterparty_profiles 上的
 * UNIQUE(applicant_id, counterparty_wallet_address, env) 约束，就是现在这条查询的匹配条件）。
 *
 * Exact lookup by (applicantId, walletAddress, env) for a Sumsub-verified auto-captured profile
 * (source='sumsub_verified'). Replaces the old counterparty-profile-service.js's findProfile() —
 * same query scope and exact-match semantics (the UNIQUE(applicant_id,
 * counterparty_wallet_address, env) constraint that used to live on travel_rule_counterparty_profiles
 * before the merge into this table is exactly what this query matches against).
 *
 * 2026-08-08 同样加入租户隔离（语义与 findEntryByWallet() 一致），虽然 applicantId 本身已经是
 * Sumsub 全局唯一 ID、实践中跨租户碰撞概率极低，这里加上纯粹是为了和地址簿其它匹配路径的隔离
 * 语义保持统一，不留下唯一一处没有租户隔离的匹配函数。
 * 2026-08-08 also added tenant isolation (same semantics as findEntryByWallet()); although
 * applicantId is already a Sumsub-global unique ID with a practically negligible cross-tenant
 * collision risk, this is added purely for consistency with the directory's other matching paths,
 * so there's no single matching function left without tenant isolation.
 *
 * 2026-08-17 支持按 currencyCode 优先匹配：同一 (applicantId, wallet) 现在可能有多条按资产分开
 * 的验证档案（upsertVerifiedEntry() 的去重键纳入了 currency_code，见
 * docker/init_counterparty_directory_asset_dedup.sql），传 currencyCode 时优先选同资产的一条，
 * 不传或没有同资产记录时退回该 (applicantId, wallet) 下最新的一条——不做硬过滤，语义同
 * findEntryByWallet() 的 currencyCode 参数。
 * 2026-08-17 supports preferring a currencyCode match: the same (applicantId, wallet) pair may now
 * have multiple per-asset verified profiles (upsertVerifiedEntry()'s dedup key now folds in
 * currency_code, see docker/init_counterparty_directory_asset_dedup.sql) — passing currencyCode
 * prefers the same-asset row; omitted or no same-asset row falls back to the most recent one for
 * that (applicantId, wallet) — not a hard filter, same semantics as findEntryByWallet()'s
 * currencyCode parameter.
 */
async function findVerifiedProfile({ applicantId, counterpartyWallet, env, currencyCode }) {
  if (!dbClient.isConfigured() || !applicantId || !counterpartyWallet) return null;
  try {
    const clientId = requestContext.getCurrentClientId();
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_counterparty_directory
        WHERE applicant_id = $1 AND wallet_address = $2 AND env = $3 AND source = 'sumsub_verified'
          AND ($4::VARCHAR IS NULL OR client_id = $4 OR client_id IS NULL)
        ORDER BY COALESCE(client_id = $4, FALSE) DESC, COALESCE(currency_code = $5, FALSE) DESC, updated_at DESC
        LIMIT 1`,
      [applicantId, counterpartyWallet, env || 'sandbox', clientId || null, currencyCode || null]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn('[Counterparty Directory] findVerifiedProfile 查询失败:', e.message);
    return null;
  }
}

/**
 * 写入/更新一条 Sumsub 验证过的自动捕获档案（source='sumsub_verified'，upsert）。取代原
 * counterparty-profile-service.js 的 saveProfile()，供 counterparty-profile-capture-service.js
 * 在出金 WebSDK 分支审核通过后调用。数据库不可用/写入失败时静默跳过，不抛出异常影响主流程。
 *
 * Writes/updates a Sumsub-verified auto-captured profile (source='sumsub_verified', upsert).
 * Replaces the old counterparty-profile-service.js's saveProfile(), called by
 * counterparty-profile-capture-service.js once the outbound WebSDK branch's review is approved.
 * Degrades silently on DB unavailability/write failure — never throws in a way that breaks the
 * caller's main flow.
 */
async function upsertVerifiedEntry({
  applicantId, senderWalletAddress, walletAddress, counterpartyType, counterpartyInfo,
  vaspInternalId, currencyCode, cryptoChain, env,
}) {
  if (!dbClient.isConfigured() || !applicantId || !walletAddress) {
    console.warn('[Counterparty Directory] 数据库未配置或缺少 applicantId/walletAddress，跳过保存验证档案');
    return;
  }
  try {
    // 调用方 counterparty-profile-capture-service.js 消费阶段已经用登记时存的 clientId 重新
    // runWithClientId() 包过一层（见该文件 2026-08-06 的跨请求 clientId 处理），这里直接读
    // 上下文即可，不需要额外传参。
    // The caller, counterparty-profile-capture-service.js, has already re-wrapped this in
    // runWithClientId() at consumption time using the clientId it captured at registration time
    // (see that file's 2026-08-06 cross-request clientId handling) — reading the context directly
    // here needs no extra parameter.
    const clientId = requestContext.getCurrentClientId();
    await dbClient.query(
      `INSERT INTO travel_rule_counterparty_directory
         (source, applicant_id, client_id, sender_wallet_address, wallet_address, counterparty_type,
          counterparty_info, vasp_internal_id, currency_code, crypto_chain, env)
       VALUES ('sumsub_verified', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (COALESCE(applicant_id, ''), COALESCE(client_id, ''), wallet_address, COALESCE(currency_code, ''), COALESCE(wallet_id, ''), env, source) DO UPDATE SET
         sender_wallet_address = EXCLUDED.sender_wallet_address,
         counterparty_type     = EXCLUDED.counterparty_type,
         counterparty_info     = EXCLUDED.counterparty_info,
         vasp_internal_id      = EXCLUDED.vasp_internal_id,
         crypto_chain          = EXCLUDED.crypto_chain,
         updated_at             = NOW()`,
      [
        applicantId, clientId || null, senderWalletAddress || null, walletAddress,
        counterpartyType === 'company' ? 'company' : 'individual',
        JSON.stringify(counterpartyInfo || {}), vaspInternalId || null,
        currencyCode || null, cryptoChain || null, env || 'sandbox',
      ]
    );
    console.log(`[Counterparty Directory] Sumsub 验证档案已保存 (applicantId=${applicantId}, wallet=${walletAddress})`);
  } catch (e) {
    console.warn('[Counterparty Directory] upsertVerifiedEntry 保存失败:', e.message);
  }
}

/**
 * 找与一条新白名单条目「占同一个槽位」的已有记录：同一 workspace、同地址（0x 地址忽略大小写）、同资产（币种，
 * 网络已包含在资产 ID 里）、同环境和租户，来源是人工或白名单、已确认。**不比较身份**（用户 2026-10-22 明确：
 * 只要同一 workspace 里这个地址 + 资产已经被绑定过，就需要本公司客户确认，不论身份、externalUserId 是否一致）。
 * 多条时按「已关联客户 > 人工 > 更新时间新」排序。不同 workspace、不同资产都不算同一个槽位（各自独立管理）。
 * 数据库不可用/查询失败返回 []，绝不抛出。
 * Finds the existing records that "occupy the same slot" as a new whitelist entry: the same workspace, address
 * (0x addresses case-insensitively), asset (currency — the network is already part of the asset ID), environment
 * and tenant, source manual or whitelist, confirmed. **Identity is not compared** (explicit user decision,
 * 2026-10-22: once this address + asset has been bound in the same workspace, the company client must confirm,
 * regardless of whether identity or externalUserId match). Several rows are ordered "linked client > manual >
 * most recent". A different workspace or asset is not the same slot (managed independently). Returns [] when the
 * DB is unavailable or the query fails, never throws.
 */
async function findSameSlotEntries(newEntry) {
  if (!dbClient.isConfigured() || !newEntry?.id || !newEntry.wallet_address || !newEntry.currency_code || !newEntry.fireblocks_workspace_id) return [];
  try {
    const clientId = requestContext.getCurrentClientId();
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_counterparty_directory
        WHERE ${addrMatch('$1')} AND currency_code = $2 AND env = $3 AND fireblocks_workspace_id = $4
          AND status = 'active' AND source IN ('manual', 'whitelist') AND id <> $5
          AND ($6::VARCHAR IS NULL OR client_id = $6 OR client_id IS NULL)
        ORDER BY (company_client_id IS NOT NULL) DESC, (source = 'manual') DESC, updated_at DESC
        LIMIT 10`,
      [newEntry.wallet_address, newEntry.currency_code, newEntry.env || 'sandbox', newEntry.fireblocks_workspace_id, newEntry.id, clientId || null]
    );
    return result.rows;
  } catch (e) {
    console.warn('[Counterparty Directory] findSameSlotEntries 查询失败:', e.message);
    return [];
  }
}

/**
 * 同槽位的另一条已确认记录（最优先的一条）；没有则 null。webhook 路径据此发「Different Details」确认邮件给本公司客户，
 * 全量同步路径据此在管理页标记重复记录给管理员——两条路径用的是同一个判断。
 * The other confirmed record in the same slot (the best-ranked one), or null. The webhook path uses it to send the
 * "Different Details" confirmation email to the company client, the full-sync path to flag the duplicate on the
 * management page for an admin — both paths share the same decision.
 */
async function findDuplicateEntry(newEntry) {
  return (await findSameSlotEntries(newEntry))[0] || null;
}

/**
 * 「同一个白名单名称」的分组条件（SQL 片段，供下面三个函数共用）：同一个 workspace 里、来源是 Fireblocks 白名单、
 * 已确认（active），并且是同一个白名单钱包（wallet_id 相同）或白名单名称相同（忽略大小写和首尾空格）。
 * 一个 Fireblocks 白名单钱包下挂着多个资产地址，每个资产地址在地址簿里是一条记录——它们共用同一个名称，也共用同一个
 * 对手方，所以通知邮箱按这个分组共用。不同 workspace 即使名称相同也不算同一组。
 * 参数：$1=workspace $2=wallet_id $3=label $4=env $5=租户 clientId $6=要排除的条目 id。
 * The "same whitelist name" grouping condition (a SQL fragment shared by the three functions below): the same
 * workspace, source Fireblocks whitelist, confirmed (active), and either the same whitelist wallet (same
 * wallet_id) or the same whitelist name (case-insensitive, trimmed). A Fireblocks whitelist wallet carries several
 * asset addresses, each a separate row in the directory — they share one name and one counterparty, so the
 * notification email is shared across the group. The same name in another workspace is not the same group.
 * Params: $1=workspace $2=wallet_id $3=label $4=env $5=tenant clientId $6=the entry id to exclude.
 */
const GROUP_WHERE = `source = 'whitelist' AND status = 'active' AND fireblocks_workspace_id = $1 AND env = $4
          AND ($5::VARCHAR IS NULL OR client_id = $5 OR client_id IS NULL) AND id <> $6
          AND (($2::VARCHAR IS NOT NULL AND wallet_id = $2)
               OR ($3::VARCHAR IS NOT NULL AND btrim($3::VARCHAR) <> '' AND lower(btrim(label)) = lower(btrim($3::VARCHAR))))`;

const groupParams = (entry) => [
  entry.fireblocks_workspace_id, entry.wallet_id || null, entry.label || null,
  entry.env || 'sandbox', requestContext.getCurrentClientId() || null, entry.id,
];

/**
 * 新建的白名单条目没有通知邮箱时：取同一个白名单名称（同 workspace）下「最早一条填了通知邮箱的记录」的邮箱，
 * 自动填进这条。只在这条的邮箱为空时才写，绝不覆盖已有的。返回更新后的行，没有可填的返回 null。绝不抛出。
 * When a newly created whitelist entry has no notification email: takes the email of "the earliest record with a
 * notification email" under the same whitelist name (same workspace) and fills it in. Only written when this
 * entry's email is empty — never overwrites an existing one. Returns the updated row, or null when there is
 * nothing to fill in. Never throws.
 */
async function fillGroupEmail(entry) {
  if (!dbClient.isConfigured() || !entry?.id || entry.source !== 'whitelist' || !entry.fireblocks_workspace_id) return null;
  if (entry.client_notify_email) return null;
  try {
    const found = await dbClient.query(
      `SELECT id, client_notify_email FROM travel_rule_counterparty_directory
        WHERE ${GROUP_WHERE} AND client_notify_email IS NOT NULL AND client_notify_email <> ''
        ORDER BY created_at, id LIMIT 1`,
      groupParams(entry)
    );
    const src = found.rows[0];
    if (!src) return null;
    const r = await dbClient.query(
      `UPDATE travel_rule_counterparty_directory SET client_notify_email = $2, updated_at = NOW()
        WHERE id = $1 AND (client_notify_email IS NULL OR client_notify_email = '') RETURNING ${COLUMNS}`,
      [entry.id, src.client_notify_email]
    );
    if (r.rows[0]) console.log(`[Counterparty Directory] 条目 #${entry.id} 的通知邮箱沿用同白名单名称下最早的记录 #${src.id}`);
    return r.rows[0] || null;
  } catch (e) {
    console.warn(`[Counterparty Directory] fillGroupEmail 失败 (entryId=${entry.id}):`, e.message);
    return null;
  }
}

/**
 * 一条白名单记录的通知邮箱被填写 / 更新后：同一个白名单名称（同 workspace）下其它「还没有通知邮箱」的记录自动填上
 * 这个邮箱；已经有邮箱的一律不覆盖。返回被补上邮箱的行（可能为空数组）。绝不抛出。
 * After a whitelist entry's notification email is filled in / updated: the other records under the same whitelist
 * name (same workspace) that "have no notification email yet" get this email automatically; those that already
 * have one are never overwritten. Returns the rows that were filled (possibly empty). Never throws.
 */
async function propagateEmailToGroup(entry) {
  if (!dbClient.isConfigured() || !entry?.id || entry.source !== 'whitelist' || entry.status !== 'active') return [];
  if (!entry.client_notify_email || !entry.fireblocks_workspace_id) return [];
  try {
    const r = await dbClient.query(
      `UPDATE travel_rule_counterparty_directory SET client_notify_email = $7, updated_at = NOW()
        WHERE ${GROUP_WHERE} AND (client_notify_email IS NULL OR client_notify_email = '')
        RETURNING ${COLUMNS}`,
      [...groupParams(entry), entry.client_notify_email]
    );
    if (r.rows.length) console.log(`[Counterparty Directory] 条目 #${entry.id} 的通知邮箱已补到同白名单名称下的 ${r.rows.length} 条记录: ${r.rows.map(x => '#' + x.id).join(', ')}`);
    return r.rows;
  } catch (e) {
    console.warn(`[Counterparty Directory] propagateEmailToGroup 失败 (entryId=${entry.id}):`, e.message);
    return [];
  }
}

/** 把新条目标成「待确认」并记下与哪条旧条目冲突（不参与匹配，旧条目继续生效直到客户做决定）
 *  Marks the new entry Pending and records which old entry it conflicts with (takes no part in matching;
 *  the old entry stays in force until the client decides) */
async function markConflict(newId, oldEntry, origin = 'confirm') {
  const note = origin === 'sync'
    ? `全量同步后出现重复记录：与条目 #${oldEntry.id} 同一 workspace、同地址、同资产，需要管理员处理（保留请改为「已确认」；不要请改为「已替代 / 舍弃」，不要直接删除，否则下次同步会再次出现）/ A duplicate appeared after a full sync: same workspace, address and asset as entry #${oldEntry.id} — needs an admin (to keep it set it Confirmed; to drop it set it Superseded rather than deleting it, otherwise the next sync recreates it)`
    : `与条目 #${oldEntry.id} 冲突：同一 workspace 下同地址同资产已被绑定过，等待本公司客户在确认页选择使用最新信息或保留现有信息 / Conflicts with entry #${oldEntry.id}: the same workspace has already bound this address and asset — awaiting the company client's choice on the confirm page`;
  const result = await dbClient.query(
    `UPDATE travel_rule_counterparty_directory
        SET status = 'pending', conflict_entry_id = $2, notes = $3, updated_at = NOW()
      WHERE id = $1 RETURNING ${COLUMNS}`,
    [newId, oldEntry.id, note]
  );
  return result.rows[0] || null;
}

/**
 * 自动入金收到地址簿里没有的发送方地址时，自动建一条待确认条目（source='inbound_auto'，
 * status='pending'），供运营在「已录入对手方」页确认/补全；待确认条目不参与任何扫描匹配
 * （见 findEntryByWallet() 的 status 过滤）。
 * 同一 (钱包, 币种, 租户, env) 再次收到入金时只刷新 updated_at，不新增、也不覆盖运营已经补全
 * 或确认过的内容——冲突分支不动 status/身份字段。
 * 数据库不可用/写入失败时返回 null，绝不抛出（不能打断入金 webhook 主流程）。
 *
 * When automated inbound receives a sender address that isn't in the directory, auto-creates a
 * pending entry (source='inbound_auto', status='pending') for staff to confirm/complete on the
 * "Entered Counterparties" page; pending entries take part in no scan/match (see the status filter in
 * findEntryByWallet()). A repeat deposit from the same (wallet, currency, tenant, env) only refreshes
 * updated_at — it neither adds a row nor overwrites anything staff already completed/confirmed (the
 * conflict branch leaves status/identity fields alone). The returned row carries `inserted` (true only
 * when this call actually created it), and companyClientId (the receiving company client) is written only
 * on creation, as the recipient for the confirmation email. Returns null when the DB is unavailable or
 * the write fails and never throws (it must not break the inbound webhook's main flow).
 */
async function recordPendingInboundSender({ walletAddress, currencyCode, cryptoChain, fireblocksWorkspaceId, env, txnId, amount, companyClientId }) {
  if (!dbClient.isConfigured() || !walletAddress) return null;
  try {
    const clientId = requestContext.getCurrentClientId();
    const note = `自动入金发现的未登记发送方 / Unregistered sender seen by automated inbound (txn ${txnId || '-'}, amount ${amount ?? '-'} ${currencyCode || ''})`.trim();
    // 先按「忽略大小写」找已有的同槽位待确认条目：同一个 EVM 地址换了大小写写法再次入金，不应该另建一条
    // First look for an existing pending entry for the same slot, case-insensitively: the same EVM address
    // deposited again in a different casing must not create a second entry
    const existing = await dbClient.query(
      `UPDATE travel_rule_counterparty_directory SET updated_at = NOW()
        WHERE id = (SELECT id FROM travel_rule_counterparty_directory
                     WHERE source = 'inbound_auto' AND status = 'pending' AND ${addrMatch('$1')}
                       AND COALESCE(currency_code, '') = COALESCE($2::VARCHAR, '') AND env = $3
                       AND COALESCE(client_id, '') = COALESCE($4::VARCHAR, '')
                     LIMIT 1)
        RETURNING ${COLUMNS}, FALSE AS inserted`,
      [walletAddress, currencyCode || null, env || 'sandbox', clientId || null]
    );
    if (existing.rows[0]) return existing.rows[0];
    const result = await dbClient.query(
      `INSERT INTO travel_rule_counterparty_directory
         (source, status, counterparty_type, counterparty_info, wallet_address, currency_code,
          crypto_chain, fireblocks_workspace_id, env, client_id, notes, company_client_id)
       VALUES ('inbound_auto', 'pending', 'company', '{}', $1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (COALESCE(applicant_id, ''), COALESCE(client_id, ''), wallet_address, COALESCE(currency_code, ''), COALESCE(wallet_id, ''), env, source) DO UPDATE SET
         updated_at = NOW()
       RETURNING ${COLUMNS}, (xmax = 0) AS inserted`,
      [walletAddress, currencyCode || null, cryptoChain || null, fireblocksWorkspaceId || null, env || 'sandbox', clientId || null, note, companyClientId || null]
    );
    return result.rows[0] || null;
  } catch (e) {
    console.warn(`[Counterparty Directory] recordPendingInboundSender 保存失败 (wallet=${walletAddress}):`, e.message);
    return null;
  }
}

/**
 * 找与一条新白名单条目同槽位（同 workspace、同资产、同环境和租户、地址相同——0x 地址忽略大小写）的
 * 「待确认入金条目」（source='inbound_auto'）。不同 workspace 不匹配（各 workspace 独立管理，客户把白名单建
 * 在别的 workspace 时由管理员处理）。数据库不可用/失败返回 []，绝不抛出。
 * Finds the pending inbound entries (source='inbound_auto') in the same slot as a new whitelist entry: the
 * same workspace, asset, environment and tenant, and the same address (0x addresses case-insensitively). A
 * different workspace does not match (workspaces are managed independently; when a client whitelists in the
 * wrong workspace an admin handles it). Returns [] when the DB is unavailable or fails, never throws.
 */
async function findPendingInboundForSlot(entry) {
  if (!dbClient.isConfigured() || !entry?.wallet_address || !entry.fireblocks_workspace_id) return [];
  try {
    const clientId = requestContext.getCurrentClientId();
    const result = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_counterparty_directory
        WHERE source = 'inbound_auto' AND status = 'pending' AND ${addrMatch('$1')}
          AND COALESCE(currency_code, '') = COALESCE($2::VARCHAR, '') AND env = $3 AND fireblocks_workspace_id = $4
          AND ($5::VARCHAR IS NULL OR client_id = $5 OR client_id IS NULL) AND id <> $6
        ORDER BY id`,
      [entry.wallet_address, entry.currency_code || null, entry.env || 'sandbox', entry.fireblocks_workspace_id, clientId || null, entry.id]
    );
    return result.rows;
  } catch (e) {
    console.warn('[Counterparty Directory] findPendingInboundForSlot 查询失败:', e.message);
    return [];
  }
}

/** 把待确认入金条目并入新白名单条目：转为 superseded 墓碑（conflict_entry_id 指向合并去向），不物理删除 */
/** Merges a pending inbound entry into the new whitelist entry: turns it into a superseded tombstone
 *  (conflict_entry_id points at where it was merged), never physically deleted */
async function supersedeMerged(pendingId, targetId) {
  const note = `已并入白名单条目 #${targetId}：Fireblocks 已为该地址创建白名单 / Merged into whitelist entry #${targetId}: the address has been whitelisted in Fireblocks`;
  const r = await dbClient.query(
    `UPDATE travel_rule_counterparty_directory
        SET status = 'superseded', conflict_entry_id = $2, notes = $3, updated_at = NOW()
      WHERE id = $1 AND status = 'pending' RETURNING ${COLUMNS}`,
    [pendingId, targetId, note]
  );
  return r.rows[0] || null;
}

/** 记下「请先建白名单」通知 / 提醒已发（各最多一次） / Records that the "create a whitelist first" notice / reminder was sent (once each) */
async function markInboundNoticeSent(id, kind) {
  const col = kind === 'reminder' ? 'inbound_reminder_sent_at' : 'inbound_notice_sent_at';
  await dbClient.query(`UPDATE travel_rule_counterparty_directory SET ${col} = NOW() WHERE id = $1`, [id]);
}

/** 通知已发出超过 days 天、仍是待确认、还没发过提醒的入金条目 / Inbound entries whose notice went out more than `days` days ago, still Pending, with no reminder yet */
async function listInboundDueForReminder(days) {
  if (!dbClient.isConfigured()) return [];
  const result = await dbClient.query(
    `SELECT ${COLUMNS} FROM travel_rule_counterparty_directory
      WHERE source = 'inbound_auto' AND status = 'pending'
        AND inbound_notice_sent_at IS NOT NULL AND inbound_reminder_sent_at IS NULL
        AND inbound_notice_sent_at < NOW() - ($1 || ' days')::interval
      ORDER BY inbound_notice_sent_at LIMIT 100`,
    [String(days)]
  );
  return result.rows;
}

/**
 * 从 Fireblocks 白名单钱包名解析对手方公司全称（counterparty_info.fullName）：定位第一个出现的
 * 英文 "-" 或 "_"，取其后到结尾的部分并去掉首尾空格，如 "CTXOTC123-Kang's Future Pty Ltd" →
 * "Kang's Future Pty Ltd"、"RR CO - Richie fb_eth" → "Richie fb_eth"。没有分隔符、或分隔符后为空时
 * 返回完整钱包名（去首尾空格）；钱包名为空返回 null。label 仍存完整钱包名，不经过这里。
 *
 * Derives the counterparty company's full name (counterparty_info.fullName) from a Fireblocks
 * whitelist wallet name: finds the first ASCII "-" or "_" and takes everything after it to the end,
 * trimmed, e.g. "CTXOTC123-Kang's Future Pty Ltd" -> "Kang's Future Pty Ltd", "RR CO - Richie fb_eth"
 * -> "Richie fb_eth". With no separator, or nothing after it, returns the whole wallet name (trimmed);
 * returns null for an empty wallet name. label still stores the full wallet name and doesn't go
 * through this.
 */
function deriveFullNameFromWalletName(walletName) {
  const name = (walletName || '').trim();
  if (!name) return null;
  const sepIndex = name.search(/[-_]/);
  if (sepIndex === -1) return name;
  return name.slice(sepIndex + 1).trim() || name;
}

// "前缀-IND/COM-名称"：前缀不含分隔符，两个分隔符均可为 "-" 或 "_"，IND/COM 不区分大小写、允许两侧空格
// "PREFIX-IND/COM-Name": the prefix contains no separator, either separator may be "-" or "_",
// IND/COM is case-insensitive with optional surrounding spaces
const TYPED_WALLET_NAME_RE = /^[^-_]*[-_]\s*(IND|COM)\s*[-_](.*)$/i;

/**
 * 从 Fireblocks 白名单钱包名解析对手方类型 + 身份信息 + externalUserId，返回
 * { counterpartyType, counterpartyInfo, externalUserId }；钱包名为空返回 null。
 *   - 新格式 "XXXXXX-IND/COM-名称[_externalUserId]"（第二个分隔符后非空）：
 *       先按最后一个 "_" 切出 externalUserId（没有则为 null）；
 *       COM → company，fullName = 名称段；
 *       IND → individual，名称段按第一个 "+" 拆成 firstName/lastName（"_" 已专用于 externalUserId），
 *             没有 "+" 时整段作为 firstName、lastName 留空。
 *   - 其它格式：沿用 deriveFullNameFromWalletName() 的原规则，company + 第一个分隔符后的内容，
 *     externalUserId 恒为 null。
 *   例："CTXOTC180-COM-CloudTech Blockchain Austrlia Pty Ltd_0b02dad8-485f-4944-9ffb-d79bbaf8e5b1"
 *       → company / fullName="CloudTech Blockchain Austrlia Pty Ltd" / externalUserId="0b02dad8-…"
 *
 * Parses counterparty type + identity + externalUserId from a Fireblocks whitelist wallet name,
 * returning { counterpartyType, counterpartyInfo, externalUserId }; null for an empty wallet name.
 *   - New format "XXXXXX-IND/COM-Name[_externalUserId]" (non-empty after the second separator):
 *       externalUserId is split off at the LAST "_" (null when absent);
 *       COM -> company, fullName = the name part;
 *       IND -> individual, the name part splits at its first "+" into firstName/lastName ("_" is now
 *              reserved for externalUserId); with no "+" the whole part becomes firstName and
 *              lastName is left blank.
 *   - Any other format: the original deriveFullNameFromWalletName() rule, company + the part after
 *     the first separator, with externalUserId always null.
 */
function parseWhitelistWalletName(walletName) {
  const name = (walletName || '').trim();
  if (!name) return null;

  const match = name.match(TYPED_WALLET_NAME_RE);
  const rest = match ? match[2].trim() : '';
  if (match && rest) {
    // 先用最后一个 "_" 切出 externalUserId：UUID 里只有连字符、没有下划线，用最后一个而不是第一个
    // 下划线，公司名里万一带下划线也不会被切错。没有下划线、或切出来是空的，就整段都是名称。
    // First split off externalUserId at the LAST "_": a UUID contains hyphens but no underscores, so
    // using the last underscore rather than the first keeps a company name that happens to contain
    // one intact. With no underscore, or nothing after it, the whole remainder is the name.
    const underscoreIndex = rest.lastIndexOf('_');
    const namePart       = (underscoreIndex === -1 ? rest : rest.slice(0, underscoreIndex)).trim();
    const externalUserId = underscoreIndex === -1 ? null : (rest.slice(underscoreIndex + 1).trim() || null);
    const identityPart   = namePart || rest;

    if (match[1].toUpperCase() === 'COM') {
      return { counterpartyType: 'company', counterpartyInfo: { fullName: identityPart }, externalUserId };
    }
    // 个人：名和姓用 "+" 连接（"_" 已经专门用于 externalUserId）。没有 "+" 时整段作为 firstName，
    // lastName 留空，由运营在编辑表单补全。
    // Individual: first and last name joined by "+" ("_" is now reserved for externalUserId). With no
    // "+", the whole part becomes firstName and lastName is left blank for staff to complete.
    const plusIndex = identityPart.indexOf('+');
    const firstName = (plusIndex === -1 ? identityPart : identityPart.slice(0, plusIndex)).trim();
    const lastName  = plusIndex === -1 ? '' : identityPart.slice(plusIndex + 1).trim();
    const info = {};
    if (firstName) info.firstName = firstName;
    if (lastName)  info.lastName  = lastName;
    return { counterpartyType: 'individual', counterpartyInfo: info, externalUserId };
  }

  // 旧格式（中间不是 IND/COM）：维持原样，不解析 externalUserId——现有钱包名里的下划线属于公司名的
  // 一部分（如 "Treasury-CloudTech_Test_Customer (4)"），套用新规则会把名字切坏。
  // Legacy format (no IND/COM in the middle): unchanged, and no externalUserId parsing — underscores
  // in these existing wallet names are part of the company name (e.g.
  // "Treasury-CloudTech_Test_Customer (4)"), so applying the new rule would mangle them.
  return { counterpartyType: 'company', counterpartyInfo: { fullName: deriveFullNameFromWalletName(name) }, externalUserId: null };
}

/**
 * 把一条 Fireblocks 白名单缓存地址（External/Internal Wallet）自动写入地址簿（source='whitelist'），
 * 由 fireblocks-whitelist-address-service.js 的 syncWallets() 在每次同步白名单时调用。
 *
 * 关联本公司客户（company_client_id）不在这里处理——白名单条目本身只知道 Fireblocks 侧的钱包名/ID，
 * 不知道对应现实中的哪个客户，这个字段留空，由运营在"📋 已录入的对手方"列表里手动编辑关联
 * （用户已确认，2026-08-08）。counterparty_type/counterparty_info 由 parseWhitelistWalletName() 从
 * 钱包名解析（"XXXXXX-IND/COM-名称" 格式区分个人/公司，其它格式按公司处理）；运营在编辑表单里实际
 * 改动过的记录（manually_edited）同步时整行跳过，不再覆盖。
 *
 * ON CONFLICT 目标同 uq_tr_cp_directory_dedup 索引（applicant_id 恒为 NULL，source 恒为
 * 'whitelist'）——重复同步同一个 (钱包地址, 资产, Fireblocks wallet_id) 组合时更新而不是插入新行。
 * 2026-08-17 分两步纳入 currency_code、再纳入 wallet_id：前者解决了"同一地址在 Fireblocks 里按
 * 不同资产/链分别加白"互相覆盖的问题，后者解决了另一种真实存在的情况——同一地址+同一资产被两个
 * 不同的 Fireblocks 白名单钱包（不同 wallet_id/不同标签，比如一个叫"External Treasury Wallet"、
 * 一个叫"Internal Whitelist"）各自加白，此前这种情况一样会互相覆盖（见
 * docker/init_counterparty_directory_asset_dedup.sql、docker/init_counterparty_directory_wallet_id.sql）。
 * 不会与同一钱包的人工录入条目（source='manual'）冲突，各记录独立共存。
 *
 * Auto-writes one Fireblocks whitelist cache address (External/Internal Wallet) into the directory
 * (source='whitelist'), called by syncWallets() in fireblocks-whitelist-address-service.js on every
 * whitelist sync.
 *
 * The linked company client (company_client_id) is not handled here — a whitelist entry only knows
 * the Fireblocks-side wallet name/ID, not which real-world client it corresponds to; this field is
 * left blank for staff to manually edit in the "Entered Counterparties" list (confirmed with the
 * user, 2026-08-08). counterparty_type/counterparty_info are parsed from the wallet name by
 * parseWhitelistWalletName() (the "XXXXXX-IND/COM-Name" format distinguishes individual/company; any
 * other format is treated as company); rows staff actually changed in the edit form
 * (manually_edited) are skipped entirely on sync and never overwritten.
 *
 * The ON CONFLICT target matches the uq_tr_cp_directory_dedup index (applicant_id is always NULL,
 * source is always 'whitelist') — a repeat sync of the same (wallet address, asset, Fireblocks
 * wallet_id) combination updates rather than inserts a new row. 2026-08-17 folded in currency_code
 * and then wallet_id in two steps: the former fixed "the same address whitelisted separately per
 * asset/chain in Fireblocks" overwriting itself; the latter fixed a second, genuinely-observed case
 * — the same address+asset whitelisted under two different Fireblocks wallets (different wallet_id
 * / different labels, e.g. one named "External Treasury Wallet" and another "Internal Whitelist"),
 * which used to overwrite each other the same way (see
 * docker/init_counterparty_directory_asset_dedup.sql,
 * docker/init_counterparty_directory_wallet_id.sql). Never conflicts with a manual entry
 * (source='manual') for the same wallet — the rows coexist independently.
 */
async function upsertFromWhitelist({ walletAddress, walletName, currencyCode, cryptoChain, fireblocksWorkspaceId, walletId, env }) {
  if (!dbClient.isConfigured() || !walletAddress) return null;
  // label 存完整钱包名；钱包无名称时沿用此前的 wallet_id（"EXTERNAL_WALLET:<id>"）兜底。
  // 类型 + 身份信息按 parseWhitelistWalletName() 从钱包名解析，钱包无名称时退回 company + label。
  // label stores the full wallet name, falling back to wallet_id ("EXTERNAL_WALLET:<id>") for an
  // unnamed wallet as before. Type + identity are parsed via parseWhitelistWalletName(), falling back
  // to company + label for an unnamed wallet.
  const label = walletName || walletId || walletAddress;
  const { counterpartyType, counterpartyInfo, externalUserId } = parseWhitelistWalletName(walletName)
    || { counterpartyType: 'company', counterpartyInfo: { fullName: label }, externalUserId: null };
  try {
    // 调用方（fireblocks-whitelist-address-service.js 的 syncAddresses()/
    // handleWalletAssetAddedWebhook()）需要在解析出 workspace 绑定的凭证后用 runWithClientId()
    // 包一层，这里才能读到值——两处调用方均已在 2026-08-08 补上这层包裹。
    // The callers (syncAddresses()/handleWalletAssetAddedWebhook() in
    // fireblocks-whitelist-address-service.js) need to wrap this in runWithClientId() after
    // resolving the workspace-bound credential for this to read anything — both call sites were
    // updated with that wrapping on 2026-08-08.
    const clientId = requestContext.getCurrentClientId();
    const result = await dbClient.query(
      `INSERT INTO travel_rule_counterparty_directory
         (source, label, wallet_address, counterparty_type, counterparty_info,
          currency_code, crypto_chain, fireblocks_workspace_id, env, client_id, wallet_id,
          external_user_id)
       VALUES ('whitelist', $1, $2, $10, $3, $4, $5, $6, $7, $8, $9, $11)
       ON CONFLICT (COALESCE(applicant_id, ''), COALESCE(client_id, ''), wallet_address, COALESCE(currency_code, ''), COALESCE(wallet_id, ''), env, source) DO UPDATE SET
         label                   = EXCLUDED.label,
         counterparty_type       = EXCLUDED.counterparty_type,
         counterparty_info       = EXCLUDED.counterparty_info,
         crypto_chain            = EXCLUDED.crypto_chain,
         fireblocks_workspace_id = EXCLUDED.fireblocks_workspace_id,
         -- 钱包名里解析不出 externalUserId 时保留库里已有的值，不把运营手填的清空
         -- Keeps an existing value when the wallet name carries no externalUserId, so a
         -- staff-entered one is never wiped
         external_user_id        = COALESCE(EXCLUDED.external_user_id, travel_rule_counterparty_directory.external_user_id),
         updated_at              = NOW()
       WHERE travel_rule_counterparty_directory.manually_edited = FALSE
       RETURNING ${COLUMNS}, (xmax = 0) AS inserted`,
      [
        label, walletAddress,
        JSON.stringify(counterpartyInfo),
        currencyCode || null, cryptoChain || null, fireblocksWorkspaceId || null, env || 'sandbox',
        clientId || null, walletId || null, counterpartyType, externalUserId || null,
      ]
    );
    if (result.rows[0]) return result.rows[0];

    // 冲突行已被人工修改（manually_edited）→ 上面的 DO UPDATE 被 WHERE 跳过、RETURNING 为空，
    // 这里按同一去重键把原记录原样读回，调用方（handleWalletAssetAddedWebhook 的自动关联判定）
    // 仍然拿得到条目 id。
    // The conflicting row was manually edited (manually_edited) -> the DO UPDATE above is skipped by
    // its WHERE and RETURNING is empty; read the existing row back unchanged by the same dedup key so
    // callers (handleWalletAssetAddedWebhook's auto-link decision) still get the entry id.
    const existing = await dbClient.query(
      `SELECT ${COLUMNS} FROM travel_rule_counterparty_directory
        WHERE source = 'whitelist' AND applicant_id IS NULL
          AND COALESCE(client_id, '') = COALESCE($1::VARCHAR, '') AND wallet_address = $2
          AND COALESCE(currency_code, '') = COALESCE($3::VARCHAR, '')
          AND COALESCE(wallet_id, '') = COALESCE($4::VARCHAR, '') AND env = $5
        LIMIT 1`,
      [clientId || null, walletAddress, currencyCode || null, walletId || null, env || 'sandbox']
    );
    return existing.rows[0] || null;
  } catch (e) {
    console.warn(`[Counterparty Directory] upsertFromWhitelist 保存失败 (wallet=${walletAddress}):`, e.message);
    return null;
  }
}

/**
 * 白名单资产被移除（external/internal_wallet.asset.removed）时清掉对应的地址簿行
 * （source='whitelist'）。按 (wallet_id, currency_code) 定位，传了 walletAddress 时只删该地址那一行——
 * 避免乱序投递时误删同一 (钱包, 资产) 下已经换成的新地址。租户条件与 upsertFromWhitelist() /
 * findEntryByWallet() 一致（当前请求有 clientId 上下文时只动本租户或未打标的行）。
 * 与全量同步里的 pruneStaleEntries() 一样不区分 manually_edited——白名单里已经不存在的地址，
 * 不应继续作为可匹配的对手方留在地址簿里。
 *
 * Removes the directory rows (source='whitelist') for a whitelisted asset that was removed
 * (external/internal_wallet.asset.removed). Located by (wallet_id, currency_code); when walletAddress
 * is given, only that address's row is deleted — avoiding wrongly deleting a newer address that has
 * already replaced it under the same (wallet, asset) when events are delivered out of order. The
 * tenant condition matches upsertFromWhitelist()/findEntryByWallet(). Like pruneStaleEntries() in the
 * full sync, manually_edited is not spared — an address that no longer exists in the whitelist should
 * not stay behind as a matchable counterparty.
 * @returns {Promise<number>} 删除的行数 / number of rows deleted
 */
async function deleteWhitelistEntries({ walletId, currencyCode, walletAddress = null }) {
  if (!dbClient.isConfigured() || !walletId || !currencyCode) return 0;
  const clientId = requestContext.getCurrentClientId();
  const result = await dbClient.query(
    `DELETE FROM travel_rule_counterparty_directory
      WHERE source = 'whitelist' AND wallet_id = $1 AND currency_code = $2
        AND ($3::VARCHAR IS NULL OR wallet_address = $3)
        AND ($4::VARCHAR IS NULL OR client_id = $4 OR client_id IS NULL)`,
    [walletId, currencyCode, walletAddress, clientId || null]
  );
  return result.rowCount || 0;
}

/**
 * 补救：asset.added 到达时，发现同一 (wallet_id, currency_code) 下地址簿里已有地址不同的白名单行
 * （说明之前的 removed 事件没被处理就又加了新地址）→ 把旧行更新成新地址，而不是留下孤儿或另起一行，
 * 这样运营已经关联的本公司客户 / 手工修改过的身份信息不会丢。
 *   - 新地址的行已经存在：旧行全部删除（新行本身由随后的 upsertFromWhitelist() 维护）
 *   - 新地址的行不存在：把最新的一条旧行改成新地址，其余旧行删除
 * 更新时 updated_at 刷新；唯一索引包含 wallet_address，所以先判断再改，避免撞索引。
 *
 * Remediation: when asset.added arrives and the directory already has whitelist rows with a
 * different address under the same (wallet_id, currency_code) — meaning an earlier removed event was
 * never processed before a new address was added — update the old row to the new address instead of
 * leaving an orphan or starting a separate row, so a company client the staff already linked / a
 * manually edited identity is preserved.
 *   - A row for the new address already exists: all old rows are deleted (the new row itself is
 *     maintained by the upsertFromWhitelist() that follows)
 *   - No row for the new address: the most recent old row is rewritten to the new address, the rest deleted
 * @returns {Promise<{replaced:number, deleted:number, oldAddresses:string[]}>}
 */
async function replaceWhitelistAddress({ walletId, currencyCode, newAddress }) {
  const none = { replaced: 0, deleted: 0, oldAddresses: [] };
  if (!dbClient.isConfigured() || !walletId || !currencyCode || !newAddress) return none;
  const clientId = requestContext.getCurrentClientId();
  const tenantClause = `($3::VARCHAR IS NULL OR client_id = $3 OR client_id IS NULL)`;

  const olds = await dbClient.query(
    `SELECT id, wallet_address, client_id FROM travel_rule_counterparty_directory
      WHERE source = 'whitelist' AND wallet_id = $1 AND currency_code = $2 AND wallet_address <> $4
        AND ${tenantClause}
      ORDER BY updated_at DESC`,
    [walletId, currencyCode, clientId || null, newAddress]
  );
  if (!olds.rows.length) return none;

  const existing = await dbClient.query(
    `SELECT id FROM travel_rule_counterparty_directory
      WHERE source = 'whitelist' AND wallet_id = $1 AND currency_code = $2 AND wallet_address = $4
        AND ${tenantClause} LIMIT 1`,
    [walletId, currencyCode, clientId || null, newAddress]
  );

  let toDelete = olds.rows;
  let replaced = 0;
  if (!existing.rows.length) {
    const keep = olds.rows[0];
    await dbClient.query(
      `UPDATE travel_rule_counterparty_directory SET wallet_address = $1, updated_at = NOW() WHERE id = $2`,
      [newAddress, keep.id]
    );
    replaced = 1;
    toDelete = olds.rows.slice(1);
  }
  for (const row of toDelete) {
    await dbClient.query(`DELETE FROM travel_rule_counterparty_directory WHERE id = $1`, [row.id]);
  }
  return { replaced, deleted: toDelete.length, oldAddresses: olds.rows.map(r => r.wallet_address) };
}

module.exports = {
  createEntry, listEntries, getEntry, updateEntry, deleteEntry,
  findEntryByWallet, findDuplicateEntry, markConflict, fillGroupEmail, propagateEmailToGroup,
  findPendingInboundForSlot, supersedeMerged, markInboundNoticeSent, listInboundDueForReminder, recordPendingInboundSender, counterpartyGreetingName, findVerifiedProfile, upsertVerifiedEntry, upsertFromWhitelist,
  deleteWhitelistEntries, replaceWhitelistAddress,
  deriveFullNameFromWalletName, parseWhitelistWalletName,
};
