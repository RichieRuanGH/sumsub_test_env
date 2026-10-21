-- 登录账号加 role：'admin'（默认，可访问全部页面，保持现有行为）| 'counterparty_only'（登录后只能访问
-- 「已录入对手方管理」页及其接口，进不了 Travel Rule 中间件主项目）。已有账号全部落在默认 'admin'。
--
-- Adds role to login accounts: 'admin' (the default — full access, current behavior) |
-- 'counterparty_only' (after login can only reach the "Entered Counterparties" page and its APIs,
-- never the main Travel Rule middleware project). Existing accounts all land on the default 'admin'.
ALTER TABLE app_users
  ADD COLUMN IF NOT EXISTS role VARCHAR(30) NOT NULL DEFAULT 'admin';
