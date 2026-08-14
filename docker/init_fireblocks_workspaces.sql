-- Fireblocks 多 Workspace 凭证表：把此前"添加 Workspace"依赖的本地文件存储
-- （auth/fireblocks_secret_<id>.key + config/fireblocks-workspaces.json）改为持久化到数据库，
-- 私钥用 AES-256-GCM 加密落库（见 src/services/credential-crypto.js，与 sumsub_credentials 表
-- 同一套加密方案），彻底不再依赖远端/本地部署环境是否正确挂载了 auth/、config/ 这两个目录
-- （2026-08-14 修复远端 EROFS 报错时发现：远端部署脚本把 auth/ 挂载成了只读，config/ 干脆没挂载，
-- 导致新增 Workspace 要么直接写入失败，要么写成功了但下次重新部署就静默丢失）。
-- 独立 SQL 文件，随 docker-compose.yml 的 volume 挂载条目一并加载到 /docker-entrypoint-initdb.d/。
-- 用 CREATE TABLE IF NOT EXISTS，可安全对已初始化过的数据库重复执行。
--
-- 顶层"默认/单 Workspace"凭证（前端展示为 id='(default)'，来自 .env 的
-- FIREBLOCKS_API_KEY/FIREBLOCKS_SECRET_KEY_PATH）不在这张表管理范围内，继续走 .env/本地文件——
-- 它不是运行时通过 UI 新增的，本来就不存在"重新部署后丢失"这个问题。
--
-- Fireblocks multi-workspace credential table: moves the "Add Workspace" flow off local-file
-- storage (auth/fireblocks_secret_<id>.key + config/fireblocks-workspaces.json) to the database,
-- with the private key AES-256-GCM encrypted at rest (see src/services/credential-crypto.js, same
-- encryption scheme as the sumsub_credentials table) — no longer depends on whether the remote/local
-- deployment environment happens to have the auth/ and config/ directories mounted correctly
-- (discovered while fixing a remote EROFS error on 2026-08-14: the remote deploy script mounted
-- auth/ read-only, and never mounted config/ at all, so adding a Workspace either failed outright
-- or silently succeeded only to be lost on the next redeploy).
-- A standalone SQL file, loaded into /docker-entrypoint-initdb.d/ via the volume mount entry in
-- docker-compose.yml. Uses CREATE TABLE IF NOT EXISTS, safe to re-run against an already-initialized
-- database.
--
-- The top-level "default/single-workspace" credentials (shown to the frontend as id='(default)',
-- sourced from .env's FIREBLOCKS_API_KEY/FIREBLOCKS_SECRET_KEY_PATH) are out of scope for this table
-- and continue to use .env/a local file — they aren't added at runtime via the UI, so the
-- "lost on redeploy" problem never applied to them in the first place.
CREATE TABLE IF NOT EXISTS fireblocks_workspaces (
  id                  VARCHAR(128) PRIMARY KEY,   -- 前端手填的 Workspace ID（对应 Fireblocks webhook payload 里的 workspaceId），非自增
  label               VARCHAR(255),
  api_key             VARCHAR(255) NOT NULL,
  secret_key_pem_enc  TEXT NOT NULL,               -- AES-256-GCM 加密后的 RSA 私钥 PEM 全文
  api_url             VARCHAR(255) NOT NULL DEFAULT 'https://api.fireblocks.io',
  created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
