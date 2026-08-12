-- Sumsub Applicant/Travel Rule level 的运行时配置（app_level_settings 单行表，id 恒为 1）。
-- 此前这三个值只能在 .env 里改（KYC_LEVEL_INDIVIDUAL / KYC_LEVEL_COMPANY / TR_LEVEL_NAME(S)），
-- 改完要重启进程；现在做成跟 app_mail_settings 一样的运行时开关，供 Travel Rule 页面
-- 「⚙️ TR环境配置」下新增的「Level 配置」页读写，见 level-settings-service.js。
--
-- Runtime configuration for Sumsub Applicant/Travel Rule levels (a single-row app_level_settings
-- table, id is always 1). Previously these three values could only be changed in .env
-- (KYC_LEVEL_INDIVIDUAL / KYC_LEVEL_COMPANY / TR_LEVEL_NAME(S)) and required a process restart; now
-- they're a runtime toggle like app_mail_settings, read/written by the new "Level Config" page under
-- the Travel Rule page's "TR Environment Config" dropdown — see level-settings-service.js.
--
-- tr_level_names 是逗号分隔的候选列表（对应此前 .env 的 TR_LEVEL_NAMES），供手动测试面板的下拉框
-- 展示全部候选项；列表第一项同时作为「当前生效的默认 TR level」（对应此前 .env 的 TR_LEVEL_NAME），
-- 用户已确认这两个概念合并成一份数据，不再各自独立配置，避免下拉框选项和实际生效值不同步。
--
-- tr_level_names is a comma-separated candidate list (corresponds to the former .env
-- TR_LEVEL_NAMES), shown in the manual-test-panel dropdowns; its first entry doubles as "the
-- currently effective default TR level" (corresponds to the former .env TR_LEVEL_NAME) — the user
-- confirmed these two concepts should merge into one piece of data rather than being configured
-- separately, avoiding the dropdown options and the actually-effective value drifting apart.
CREATE TABLE IF NOT EXISTS app_level_settings (
  id                    SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  kyc_level_individual  VARCHAR(255) NOT NULL DEFAULT 'Level 1: OTC_MS 10.07.26',
  kyc_level_company     VARCHAR(255) NOT NULL DEFAULT 'basic-kyb-level OTC',
  tr_level_names        TEXT         NOT NULL DEFAULT 'travel-rule-sdk',
  updated_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 种子行：保证服务启动时总能查到一行；默认值与改动前 config.js 的硬编码默认值 / 当前 .env 的
-- TR_LEVEL_NAME 完全一致，保证这次迁移本身不会静默改变任何现有行为，运营需要主动去新页面修改才生效。
-- Seed row: guarantees a row always exists at startup; defaults exactly match config.js's previous
-- hardcoded defaults / the current .env TR_LEVEL_NAME, so this migration itself never silently
-- changes existing behavior — an operator must actively edit the new page for it to take effect.
INSERT INTO app_level_settings (id, kyc_level_individual, kyc_level_company, tr_level_names)
VALUES (1, 'Level 1: OTC_MS 10.07.26', 'basic-kyb-level OTC', 'travel-rule-sdk')
ON CONFLICT (id) DO NOTHING;
