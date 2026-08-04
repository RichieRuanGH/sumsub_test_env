-- 迁移：交易对手地址簿新增可选的 CEO 信息字段（仅 counterparty_type='company' 时有意义）。
-- 字段结构对齐 Sumsub KYB info.ceo（与 travel_rule_company_clients.company_info 里内嵌的 ceo
-- 结构一致），存成 JSONB：{firstName, firstNameEn, lastName, lastNameEn, nameType}。
-- nameType 由后端固定写死为 "birthName"，不接受调用方传入其它值（见
-- counterparty-directory-service.js 的校验逻辑），这里不加 CHECK 约束，交由应用层保证。
--
-- Migration: adds an optional CEO info field to the counterparty address book (only meaningful
-- when counterparty_type='company'). Field structure mirrors Sumsub KYB info.ceo (same shape as
-- the ceo object nested inside travel_rule_company_clients.company_info), stored as JSONB:
-- {firstName, firstNameEn, lastName, lastNameEn, nameType}. nameType is hardcoded to "birthName"
-- by the backend and never accepts any other caller-supplied value (see the validation logic in
-- counterparty-directory-service.js) — no CHECK constraint added here, enforced at the app layer.
ALTER TABLE travel_rule_counterparty_directory
  ADD COLUMN IF NOT EXISTS ceo_info JSONB;
