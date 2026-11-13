-- Fireblocks assetId → 通用币种代码 + 链 的公共对照表（主网 / 测试网各一套），以及 Workspace 的网络类型字段。
--
-- 背景：Fireblocks webhook 只带内部 assetId（如 USDT_ERC20、TRX_USDT_S2UZ），而 Sumsub 要的是通用币种代码和链名
-- （USDT + ETH、USDT + TRX）。内部匹配仍用 assetId，只在"发给 Sumsub 的请求体"和"邮件"两个出口转换，
-- 转换用的对照关系从 Fireblocks 的 GET /v1/assets（币种）和 GET /v1/blockchains（链）取得，存在下面的公共表里，
-- 重启不用重拉。详见 docs/ASSET_CODE_MAPPING.md 和 src/services/asset-code-service.js。
--
-- 1) fireblocks_workspaces.network_type：这个 Workspace 是主网（mainnet）还是测试网（testnet），由运营在
--    Workspace 管理里手动选择，不做 API 探测。它决定该 Workspace 的资产读写哪一张公共表。
--    已有 Workspace 升级后默认都是 'mainnet'——测试网的 Workspace 需要上线后到 Workspace 管理里手动改成 Testnet
--    （否则它查到的测试网资产会因为"链类型与网络类型不一致"被拒绝写入，并打 warn 日志）。
--    默认 / 单 Workspace 凭证（id='(default)'，来自 .env）不在这张表里，它的网络类型由环境变量
--    FIREBLOCKS_NETWORK_TYPE 决定（默认 testnet）。
-- 2) fireblocks_asset_catalog：资产公共表，按 (network_type, asset_id) 唯一，不按 Workspace 分表。
--    currency_code / chain_code 是发给 Sumsub 和邮件里展示的通用代码；asset_name / chain_name 是对应的名称
--    （如 Tether USD / TRON），供人工核对。scope 记录 Fireblocks 返回的 GLOBAL / LOCAL；批量刷新只收 GLOBAL，
--    LOCAL（Workspace 专属的自定义代币）只会在单个资产查询命中时写入，workspace_id 记录是哪个 Workspace 查到的。
-- 3) fireblocks_blockchain_catalog：链公共表（单个资产查询时"链的结果也入表"，下次同一条链不再请求）。
-- 4) fireblocks_asset_catalog_sync：每个网络类型最近一次整份刷新的时间/结果，用于"每周自动刷新一次"的判断。
--
-- 用 IF NOT EXISTS，可安全重复执行。
--
-- Public lookup tables (one set for mainnet, one for testnet) mapping a Fireblocks assetId to the generic currency
-- code + chain, plus a network-type field on Workspaces.
--
-- Background: Fireblocks webhooks only carry the internal assetId (e.g. USDT_ERC20, TRX_USDT_S2UZ), while Sumsub
-- expects the generic currency code and chain name (USDT + ETH, USDT + TRX). Internal matching keeps using the
-- assetId; conversion happens only at the two exits ("request bodies sent to Sumsub" and "emails"). The mapping
-- comes from Fireblocks' GET /v1/assets (currency) and GET /v1/blockchains (chain) and is stored in the public
-- tables below, so a restart doesn't refetch it. See docs/ASSET_CODE_MAPPING_EN.md and
-- src/services/asset-code-service.js.
--
-- 1) fireblocks_workspaces.network_type: whether this Workspace is mainnet or testnet, chosen manually by an
--    operator in Workspace management (no API probing). It decides which public table the Workspace reads/writes.
--    Existing Workspaces default to 'mainnet' after the upgrade — a testnet Workspace must be switched to Testnet
--    in Workspace management after going live (otherwise the testnet assets it finds are rejected with a warn log
--    because "the chain type doesn't match the network type").
--    The default / single-workspace credentials (id='(default)', from .env) aren't in this table; its network type
--    comes from the FIREBLOCKS_NETWORK_TYPE env var (default testnet).
-- 2) fireblocks_asset_catalog: the public asset table, unique per (network_type, asset_id), NOT split per
--    Workspace. currency_code / chain_code are the generic codes sent to Sumsub and shown in emails; asset_name /
--    chain_name are the matching names (e.g. Tether USD / TRON) for human checking. scope records Fireblocks'
--    GLOBAL / LOCAL; the bulk refresh only takes GLOBAL, while LOCAL (Workspace-specific custom tokens) is only
--    written when a single-asset lookup hits, with workspace_id recording which Workspace found it.
-- 3) fireblocks_blockchain_catalog: the public chain table (single-asset lookups also store "the chain result", so
--    the same chain isn't requested again).
-- 4) fireblocks_asset_catalog_sync: when each network type was last fully refreshed and the outcome, for the
--    "refresh automatically once a week" decision.
--
-- Uses IF NOT EXISTS, safe to re-run.

ALTER TABLE fireblocks_workspaces
  ADD COLUMN IF NOT EXISTS network_type VARCHAR(16) NOT NULL DEFAULT 'mainnet';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fireblocks_workspaces_network_type_chk') THEN
    ALTER TABLE fireblocks_workspaces
      ADD CONSTRAINT fireblocks_workspaces_network_type_chk CHECK (network_type IN ('mainnet', 'testnet'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS fireblocks_asset_catalog (
  network_type  VARCHAR(16)  NOT NULL CHECK (network_type IN ('mainnet', 'testnet')),
  asset_id      VARCHAR(128) NOT NULL,          -- Fireblocks assetId（即 GET /v1/assets 的 legacyId）/ Fireblocks assetId (the legacyId in GET /v1/assets)
  currency_code VARCHAR(64)  NOT NULL,          -- 通用币种代码，如 USDT / Generic currency code, e.g. USDT
  asset_name    VARCHAR(255),                   -- 资产名称，如 Tether USD / Asset name, e.g. Tether USD
  chain_code    VARCHAR(64)  NOT NULL,          -- 通用链代码，如 TRX / Generic chain code, e.g. TRX
  chain_name    VARCHAR(255),                   -- 链名称，如 TRON / Chain name, e.g. TRON
  blockchain_id VARCHAR(64),                    -- Fireblocks 区块链 UUID / Fireblocks blockchain UUID
  is_native     BOOLEAN      NOT NULL DEFAULT FALSE,
  scope         VARCHAR(16),                    -- GLOBAL / LOCAL
  source        VARCHAR(16)  NOT NULL DEFAULT 'bulk' CHECK (source IN ('bulk', 'single')),
  workspace_id  VARCHAR(128),                   -- 取到这条记录的 Workspace（来源追溯）/ the Workspace that fetched this row (provenance)
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (network_type, asset_id)
);

CREATE TABLE IF NOT EXISTS fireblocks_blockchain_catalog (
  network_type  VARCHAR(16)  NOT NULL CHECK (network_type IN ('mainnet', 'testnet')),
  blockchain_id VARCHAR(64)  NOT NULL,          -- Fireblocks 区块链 UUID / Fireblocks blockchain UUID
  chain_code    VARCHAR(64)  NOT NULL,          -- 通用链代码 / Generic chain code
  chain_name    VARCHAR(255),                   -- 链名称 / Chain name
  fireblocks_legacy_id VARCHAR(64),             -- Fireblocks 原始 legacyId（如 BASECHAIN_ETH），便于核对别名 / the raw Fireblocks legacyId (e.g. BASECHAIN_ETH), to check aliasing
  is_test       BOOLEAN      NOT NULL DEFAULT FALSE,
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (network_type, blockchain_id)
);

CREATE TABLE IF NOT EXISTS fireblocks_asset_catalog_sync (
  network_type      VARCHAR(16) PRIMARY KEY CHECK (network_type IN ('mainnet', 'testnet')),
  last_full_sync_at TIMESTAMPTZ,                -- 最近一次整份刷新成功的时间 / when the last full refresh succeeded
  workspace_id      VARCHAR(128),               -- 本次刷新用的 Workspace / the Workspace used for that refresh
  asset_count       INTEGER,                    -- 本次写入的资产条数 / assets written in that refresh
  last_error        TEXT,                       -- 最近一次失败原因（成功后清空）/ the last failure reason (cleared on success)
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
