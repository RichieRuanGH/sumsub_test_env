-- 给 fireblocks_workspaces 加一列 webhook_id——这个 workspace 在 Fireblocks 控制台配置的 webhook
-- 订阅本身的固定 ID（不是每次事件的 payload.id，那个每次都不同；这个是订阅本身的ID，同一订阅
-- 永远不变，见 src/webhooks/fireblocks-signature.js 头部注释）。用来替代之前那套从未真正生效过的
-- RSA 签名验证——2026-08-26 排查发现之前用的公钥其实是 Fireblocks Co-Signer Callback Handler 的
-- 验证公钥，不是 Workspace Webhook 用的，Fireblocks Workspace Webhook 请求头里根本不带签名。
-- 用 ADD COLUMN IF NOT EXISTS，可安全对已初始化过的数据库重复执行。
--
-- Adds a webhook_id column to fireblocks_workspaces — the fixed ID of this workspace's configured
-- webhook subscription in the Fireblocks console (not payload.id, which is unique per event; this
-- is the subscription's own ID, constant for a given subscription — see the header comment on
-- src/webhooks/fireblocks-signature.js). Replaces the RSA signature verification that was
-- discovered on 2026-08-26 to have never actually worked — the public key it checked against
-- turned out to be for Fireblocks' Co-Signer Callback Handler, not Workspace Webhooks, which carry
-- no signature header at all. Uses ADD COLUMN IF NOT EXISTS, safe to re-run against an
-- already-initialized database.

ALTER TABLE fireblocks_workspaces
  ADD COLUMN IF NOT EXISTS webhook_id VARCHAR(255);
