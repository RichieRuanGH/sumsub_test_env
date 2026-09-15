-- 全新数据库初始化用：只加 manually_edited 列。
--
-- 与 docker/migrations/037_counterparty_directory_manually_edited.sql 的区别：那边还有"回填人工修改标记"
-- 和"按钱包名重算类型/身份"两步，只对已有数据有意义；全新库的表是空的，不需要。另外这两步的 SQL 引用了
-- source/wallet_id/client_id 列，而 EC2 部署把整个 docker/ 目录挂成 docker-entrypoint-initdb.d，按文件名
-- 字母序执行——本文件排在 init_counterparty_directory_source.sql / _wallet_id.sql 之前，那些列此时还不存在，
-- 带上那两步会让全新库初始化直接报错。这里只依赖基础表（init_counterparty_directory.sql，字母序在前）。
--
-- Fresh-database init only: adds the manually_edited column.
--
-- Differs from docker/migrations/037_counterparty_directory_manually_edited.sql, which also backfills
-- the manual-edit flag and recomputes type/identity from wallet names — both only meaningful for
-- existing data; a fresh database's table is empty. Those steps also reference the
-- source/wallet_id/client_id columns, and the EC2 deploy mounts the whole docker/ directory as
-- docker-entrypoint-initdb.d, run in filename order — this file sorts before
-- init_counterparty_directory_source.sql / _wallet_id.sql, so those columns don't exist yet and the
-- extra steps would fail a fresh init. This only depends on the base table
-- (init_counterparty_directory.sql, which sorts earlier).
ALTER TABLE travel_rule_counterparty_directory
  ADD COLUMN IF NOT EXISTS manually_edited BOOLEAN NOT NULL DEFAULT FALSE;
