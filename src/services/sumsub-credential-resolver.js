'use strict';
/**
 * 手动/页面操作类 Sumsub 凭证解析：
 *   a. Travel Rule 页面顶部选择的凭证
 *   b. 系统设置的默认凭证
 * 两层都没有命中时返回 null，调用方退回改造前的 req.body.env + 静态 .env 配置。
 *
 * 用户明确约定（2026-08-08）：凡是通过手动提交/按钮点击/页面操作触发的事件（出金 WebSDK
 * Token、出金直接提交、入金 WebSDK Token 等），一律以页面顶部的凭证选择为准——不再支持
 * 表单内单独选一条覆盖顶部选择，也不再按表单选中的本公司客户自动反查其绑定 Workspace 的凭证
 * （旧版本这两层曾是 a/b 档，现已移除）。原因：这类操作本来就是运营在页面上"手动"发起的，
 * 让顶部选择器成为唯一的"当前在操作哪个租户"心智模型，比多层隐式优先级更不容易搞错打到哪个
 * Sumsub 账号。按 workspaceId 反查凭证的逻辑仍然保留，但只用于 Fireblocks webhook 驱动的
 * 自动化路径（fireblocks-routes.js 直接调用 sumsubCredentialService.resolveForWorkspace()，
 * 不经过这个文件）。
 *
 * Manual/page-operated Sumsub credential resolution:
 *   a. the credential selected at the top of the Travel Rule page
 *   b. the system-configured default credential
 * Returns null when neither tier matches; callers fall back to the pre-existing req.body.env +
 * static .env config.
 *
 * User-confirmed rule (2026-08-08): any event triggered via manual submission/button click/page
 * operation (outbound WebSDK token, outbound direct-submit, inbound WebSDK token, etc.) is always
 * governed by the page's top-bar credential selection — there is no longer a per-form override
 * tier, nor an auto-lookup tier that infers a credential from the workspace bound to whichever
 * company client happens to be selected in the form (both existed as tiers a/b in the previous
 * version, now removed). Rationale: these actions are already manually initiated by staff on the
 * page, so making the top-bar selector the single "which tenant am I currently operating as"
 * mental model is less error-prone than a multi-tier implicit chain. The workspaceId -> credential
 * lookup logic itself is unchanged — it's still used, just exclusively by the Fireblocks-webhook-driven
 * automation path (fireblocks-routes.js calls sumsubCredentialService.resolveForWorkspace()
 * directly, bypassing this file entirely).
 */
const sumsubCredentialService = require('./sumsub-credential-service');

async function resolveOutboundCredential({ topBarCredentialId } = {}) {
  if (topBarCredentialId) {
    const cred = await sumsubCredentialService.resolveById(topBarCredentialId);
    if (cred) return { ...cred, resolvedTier: 'top_bar' };
  }

  const def = await sumsubCredentialService.getDefault();
  if (def) return { ...def, resolvedTier: 'system_default' };

  return null;
}

module.exports = { resolveOutboundCredential };
