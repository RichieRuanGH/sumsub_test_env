# Fireblocks Asset Code → Generic Currency Code + Chain (Lookup-Table Mechanism)

**Version**: v1
**Audience**: developers / operators / compliance operations
**Last updated**: 2026-11-13
**中文**: [ASSET_CODE_MAPPING.md](ASSET_CODE_MAPPING.md)

---

## 1. Background and goal

Fireblocks webhooks only carry the internal asset code (`assetId`), e.g. `USDT_ERC20`, `TRX_USDT_S2UZ`,
`ETH_TEST5`. Sumsub's convention for `currencyCode` / `cryptoChain` in Travel Rule, however, is the **generic
currency code and chain name** (`USDT` + `ETH`, `USDT` + `TRX`). The project used to put the `assetId` as-is into
both fields, so Sumsub received `currencyCode: USDT_ERC20, cryptoChain: USDT_ERC20`, and emails showed
`USDT_ERC20`.

This mechanism converts the `assetId` into the generic currency code + chain, **only at two exits, leaving every
internal use untouched**:

| | Content |
|---|---|
| **Converted at (exits)** | (1) every request body sent to Sumsub (automatic / manual outbound and inbound submissions, WebSDK tokens, Wallet Address Book, linking a wallet to an Applicant, filters of inbound-record queries); (2) every email that contains a currency/chain |
| **Not converted (internal uses)** | counterparty-directory matching, whitelist conflict detection, auto-bind dedup, database storage — all keep using the raw `assetId` |

Examples:

| Fireblocks assetId | Currency code | Chain | Asset name | Chain name |
|---|---|---|---|---|
| `USDT_ERC20` | USDT | ETH | Tether USD | Ethereum |
| `TRX_USDT_S2UZ` | USDT | TRX | Tether USD | TRON |
| `USDT_BSC` | USDT | BSC | Tether USD | BNB Smart Chain |
| `SOL_USDC_PTHX` | USDC | SOL | USD Coin | Solana |
| `MATIC_POLYGON` | POL | POLYGON | Polygon | Polygon |
| `BASECHAIN_ETH` | ETH | BASE | Ether | Base |
| `ETH_TEST5` (testnet) | ETH | ETH | Test Ether | Ethereum Testnet Sepolia |

---

## 2. Data model

Migration file: `docker/migrations/048_fireblocks_asset_catalog.sql`.

### 2.1 Two public sets (mainnet / testnet), NOT split per Workspace

Most assets are identical across Workspaces (measured: the common assets of two production Workspaces are the same
850), so there are only two sets split by **network type**, mainnet and testnet — nothing is maintained per
Workspace.

| Table | Purpose | Primary key |
|---|---|---|
| `fireblocks_asset_catalog` | Asset table: assetId → generic currency code, asset name, generic chain code, chain name | `(network_type, asset_id)` |
| `fireblocks_blockchain_catalog` | Chain table: blockchain ID → generic chain code, chain name (a single-asset lookup also stores "the chain result") | `(network_type, blockchain_id)` |
| `fireblocks_asset_catalog_sync` | When each network type was last fully refreshed and the outcome (for the "weekly refresh" decision) | `network_type` |

Key columns of the asset table:

| Column | Meaning | Example |
|---|---|---|
| `asset_id` | Fireblocks assetId (the `legacyId` in `GET /v1/assets`) | `TRX_USDT_S2UZ` |
| `currency_code` | **Generic currency code** (sent to Sumsub / shown in emails) | `USDT` |
| `asset_name` | Asset name (for human checking) | `Tether USD` |
| `chain_code` | **Generic chain code** (sent to Sumsub / shown in emails) | `TRX` |
| `chain_name` | Chain name (for human checking) | `TRON` |
| `scope` | `GLOBAL` / `LOCAL` as returned by Fireblocks | `GLOBAL` |
| `source` | How the row got there: `bulk` (full refresh) / `single` (single-asset lookup) | `bulk` |
| `workspace_id` | The Workspace that fetched the row (provenance) | |

### 2.2 Where the data comes from

| Content | Fireblocks endpoint and field |
|---|---|
| Currency code | `GET /v1/assets` → `displaySymbol` |
| Asset name | `GET /v1/assets` → `displayName` |
| Chain code | `GET /v1/blockchains` → `legacyId` (e.g. `TRX`, `ETH`, `BSC`, `SOL`); a few unintuitive ones are aliased, below |
| Chain name | `GET /v1/blockchains` → `displayName` (e.g. `TRON`, `Ethereum`) |

Chain aliases (`CHAIN_ALIAS` in `src/services/asset-code-service.js`; every other chain code is Fireblocks'
`legacyId` as-is):

| Fireblocks legacyId | Chain code used |
|---|---|
| `BASECHAIN_ETH` | `BASE` |
| `OPT` | `OPTIMISM` |
| `ARB` | `ARBITRUM` |

Testnet: the chain code first loses its `_TEST*` suffix (`ETH_TEST5` → `ETH`, `BASECHAIN_ETH_TEST5` → `BASE`);
testnet native assets are mapped to their mainnet counterpart's code (`BTC_TEST` is written as `BTC` + `BTC`, not
Fireblocks' `tBTC`), see `NATIVE_ASSETS`.

---

## 3. A Workspace's network type (Mainnet / Testnet)

`fireblocks_workspaces.network_type` (`mainnet` / `testnet`) decides which set a Workspace reads/writes.
**It is picked by hand by an operator on the page — no API probing.**

- **Adding a Workspace**: the add form in "Fireblocks Workspace management" has a **required** "network type"
  select, and can't be submitted without it (the backend validates it too: a brand-new Workspace without it gets a
  400 straight away, without calling Fireblocks). When overwriting an existing Workspace (e.g. just rotating keys)
  it may be omitted, keeping the stored value.
- **Changing it**: the "network type" column in the list is a dropdown that takes effect immediately
  (`PATCH /api/fireblocks/workspaces/:id`; the body can be just `{ "networkType": "testnet" }`, no label needed).
  It only affects which set is read/written **from then on**; rows already written aren't migrated or deleted.
- **Default / single-workspace credentials** (the row marked "default", from `.env`): the network type comes from
  the **`FIREBLOCKS_NETWORK_TYPE`** env var (`mainnet` / `testnet`; missing or misspelled becomes `testnet`) and is
  shown read-only on the page. **If the default credentials connect to mainnet in production,
  `FIREBLOCKS_NETWORK_TYPE=mainnet` must be set.**
- **Why it has to be chosen by hand**: all three existing Workspaces have `api_url` =
  `https://api.fireblocks.io`, including the one that only holds testnet assets, so the URL can't tell them apart;
  a sandbox-type Workspace's asset catalog only holds testnet assets, and asking it for a mainnet assetId returns
  404.
- **What a wrong pick does**: before writing, the code checks that "the chain type agrees with the network type"
  (the mainnet table only takes mainnet chains, the testnet table only testnet chains). On a mismatch it **refuses
  to write** and logs a warn (`... network type is mainnet — not written to the public table, please check that
  Workspace's network type`); if a full refresh writes nothing at all, it is recorded as a failed refresh
  (`fireblocks_asset_catalog_sync.last_error`), never as "refreshed". So a wrong pick can't pollute the public
  tables — it just shows up as "conversion not taking effect for that Workspace, warns in the log"; fix the pick.

---

## 4. Lookup order and refresh

```
convert() is always synchronous, reads only the in-memory mirror, sends no request
        │
        ▼  found in the public table → use it
        ▼  not found ↓
When a webhook arrives (ensureAsset): by this Workspace's network type, call the Fireblocks single-asset endpoint
   GET /v1/assets/{id}            ← 1 request
   GET /v1/blockchains/{id}       ← 1 request (skipped when the chain table already has this chain)
   found → written to the table of that network type (asset + chain both stored)
   not found (404) → not requested again for 10 minutes
        │
        ▼  still not found ↓
Fallback: the built-in NATIVE_ASSETS (common native assets); still unrecognised → returned unchanged (never worse
than before the conversion), with one warn (once per id)
```

- **Startup**: both sets are loaded from the database into memory (`loadFromDb()`, done before `app.listen`).
  **A restart doesn't refetch from Fireblocks.**
- **First build**: when a network type's table is empty / never refreshed, it is bulk-fetched once, page by page,
  from one Workspace of that type (`GET /v1/assets` + `GET /v1/blockchains`). A check also runs after a Workspace
  is added or its network type changes, so a network type appearing for the first time builds its table right away.
- **Weekly automatic refresh**: there is no "reload everything every 6 hours" any more. In the background, every 6
  hours a check asks "is a refresh due" (**the check itself only reads the database and sends no Fireblocks
  request**); a request is only made when a network type is more than 7 days old. A failed refresh only logs and then **backs off for 24 hours**
  (the scheduled check doesn't retry meanwhile, avoiding repeated requests and warnings when something keeps failing); adding a
  Workspace / changing a network type retries immediately, unaffected by the back-off.
- **Only GLOBAL assets are taken**: the full refresh skips Workspace-specific `LOCAL` custom tokens (e.g.
  `AUDU_B6QT1TZK_DP2X`); those are only written when a "single-asset lookup" hits (`scope = 'LOCAL'`, with
  `workspace_id` recording which Workspace found it).
- **Why conversion doesn't distinguish mainnet from testnet**: the exits (Sumsub request bodies, emails) have no
  Workspace context, and mainnet and testnet assetIds don't overlap (0 in common when measured), so conversion
  simply looks the id up in both sets (mainnet first, then testnet); the network-type field only decides "which
  table to read/write".

### 4.1 Fireblocks API request counts

| Scenario | Requests |
|---|---|
| Startup (tables already built) | **0** |
| Steady state (assets already in the table) | **0** |
| First build (measured: mainnet + testnet) | 5 (`/v1/assets` 3 pages + `/v1/blockchains` 2 pages), one-off |
| Weekly refresh | about 2 to 3 per network type |
| A new asset not in the table | 1 asset + at most 1 chain, then stored and never requested again |

(Before: about 14 at every startup, then 3 to 4 more per Workspace every 6 hours.) The cumulative in-process counts
can be checked through the status endpoint, see section 6.

---

## 5. Conversion rules

`convert(currencyCode, cryptoChain)` (`src/services/asset-code-service.js`):

| Input | Result |
|---|---|
| A `currencyCode` the tables don't recognise (e.g. hand-typed `USDT` + `TRX`) | **Returned unchanged** — hand-typed values are unaffected |
| Compound assetId (`USDT_ERC20`, `TRX_USDT_S2UZ`, `ETH_TEST5`: currency ≠ id) | Both currency and chain come from the table |
| Plain code (the id is itself the currency, e.g. `USDC`, `ETH`) | Currency unchanged; an explicitly supplied generic chain is kept; the table's chain is filled in only when the chain equals the currency itself (the webhook path fills the assetId into both fields) or is empty for a native asset |
| Non-native plain code + empty chain (hand-typed `USDT`, chain left blank) | Stays empty — **we don't guess the user's chain** (Fireblocks' own `USDT` id is on Optimism and would guess wrong) |

Conversion is idempotent: converting an already-converted value changes nothing.

---

## 6. Operations

### 6.1 Status and manual refresh

| Endpoint | Purpose |
|---|---|
| `GET /api/fireblocks/asset-catalog/status` | Asset/chain counts of both sets in memory, the time / Workspace / count / failure reason of the last full refresh, and the cumulative Fireblocks request counts of this process (`assetsPages` / `blockchainsPages` / `singleAsset` / `singleBlockchain` / `fullRefreshes`) |
| `POST /api/fireblocks/asset-catalog/refresh` | body `{ "networkType": "mainnet" \| "testnet" }`, immediately fully refreshes one network type (not needed normally; for ad-hoc checks right after Fireblocks renames an asset symbol) |

Inspecting the tables directly:

```sql
SELECT network_type, asset_id, currency_code, asset_name, chain_code, chain_name
  FROM fireblocks_asset_catalog WHERE asset_id IN ('TRX_USDT_S2UZ', 'USDT_ERC20');
SELECT * FROM fireblocks_asset_catalog_sync;
```

### 6.2 Log keywords (`[AssetCode]`)

| Log | Meaning |
|---|---|
| `已从数据库载入公共表` (loaded the public tables from the database) | Startup load into memory |
| `整份刷新完成 (原因=initial/weekly/manual …)` (full refresh done) | One full refresh, including the process's cumulative request counts |
| `单个资产查询并入 mainnet/testnet 表` (single-asset lookup merged into the table) | Not in the table, found individually and written |
| `未写入公共表，请检查该 Workspace 的网络类型是否选对` (not written … check the network type) | **Wrong network type picked** (chain type disagrees with network type) |
| `没有任何资产写入 …` (nothing was written …) | A full refresh failed, most likely also a wrong network type |
| `无法识别的 assetId` (unrecognised assetId) | Neither the table nor the single lookup has it; submitted/shown as-is |

### 6.3 Troubleshooting

| Symptom | Cause / action |
|---|---|
| Sumsub still shows `USDT_ERC20` | That assetId isn't in the table and the single lookup failed too: look for `无法识别的 assetId` in the log; confirm the Workspace's network type is right and its credentials work |
| The log repeatedly shows the "wrong network type" warning | Fix the network type in Workspace management |
| A sandbox-type Workspace receives a webhook with a mainnet id | The sandbox catalog has no mainnet assets, so the single lookup 404s and isn't repeated for 10 minutes; if the mainnet table already has the id, conversion still works |
| Fireblocks renamed an asset's symbol (e.g. `MATIC` → `POL`) | Wait for the weekly refresh, or call the `refresh` endpoint |

---

## 7. Deployment / upgrade steps

1. After deploying, run `./scripts/db-migrate.sh` (applies `048_fireblocks_asset_catalog.sql`).
2. **Existing Workspaces default to `network_type = 'mainnet'` after the upgrade**: switch the testnet ones to
   Testnet in "Fireblocks Workspace management".
3. If the default credentials connect to mainnet: set `FIREBLOCKS_NETWORK_TYPE=mainnet` (default `testnet`).
   - Locally: `.env` / `docker-compose.yml` (already passed through).
   - **EC2 (GitLab dev)**: `.env` is regenerated from Secrets Manager by `scripts/render-env-from-secrets.sh` on every
     deploy, so add **`"FIREBLOCKS_NETWORK_TYPE": "mainnet"` to the JSON of the `APP_SETTINGS` secret** (the script supports it,
     default `testnet`); editing `.env` on the EC2 directly would be overwritten by the next deploy.
4. Restart the app. About 60 seconds after startup the first check runs and builds the tables of any network type that has
   none yet (a few requests; the log shows `整份刷新完成 (原因=initial …)`).
5. Check with `GET /api/fireblocks/asset-catalog/status` or the SQL above.

**EC2 deploy-order compatibility**: `scripts/ec2-remote-deploy.sh` runs `docker compose up -d` to start the new app first and
runs `db-migrate.sh` **afterwards**, so in the first seconds after the new app starts migration 048 hasn't run yet. This is
handled:
- when loading the Workspace cache and the `network_type` column doesn't exist yet (PostgreSQL error 42703), it falls back to the
  old query without that column, so Workspaces don't "vanish"; the network type is temporarily `mainnet`, and after the migration
  the next restart / reload sees the real value;
- a failed public-table load doesn't block startup, and the first check (about 60 seconds after startup) reloads once first;
- no asset table is written before the migration completes (a failed write only logs and never affects webhook handling).

**Which Workspace builds the first table**: after the upgrade every existing Workspace is `mainnet`, and some of them may in
fact be testnet ones not yet corrected. The first build tries the Workspaces of that type in order and **stops at the first
success**; only when all of them fail is it recorded as a failed refresh (`last_error`), so a wrong first pick doesn't waste the
whole build.

> A migration file is immutable once committed; to change the schema, add the next-numbered migration file.

---

## 8. Known limitations and notes

- **The chain codes are our choice — Fireblocks' `legacyId` plus a few aliases.** The Sumsub sandbox barely
  validates `cryptoChain`, so we can't verify its standard values. If Sumsub requires a particular spelling, edit
  `CHAIN_ALIAS` / `NATIVE_ASSETS` and refresh manually.
- **These are quirks of the Fireblocks data itself, used as-is without correction**: `TON`'s symbol is `GRAM`;
  `USDT_AVAX` is the bridged variant with the symbol `USDT.e`; Fireblocks' own `USDT` id is on Optimism, so it is
  `USDT` + `OPTIMISM`; some token symbols are lowercase-prefixed (`aLINK`, `cUNI`, `wDGLD`); `MATIC_POLYGON` is
  now `POL`.
- **`LOCAL` (Workspace-specific) tokens are written into the public table**, just marked `scope = 'LOCAL'`.
  Random-suffix ids (`AUDU_B6QT1TZK_DP2X`) don't collide, but short ids like `NFT1` or `CUNI` could in theory
  point to different tokens in different Workspaces — only one Workspace has ever found them so far, so there is
  no actual collision.
- **Changing a Workspace's network type doesn't migrate** already-written rows, nor delete them (they're recorded
  per asset).
- **A minor side effect on the directory's "same asset first" ordering**: the currency read from a Sumsub record
  is now the generic code (`USDT`) while the directory stores the assetId (`USDT_ERC20`), so
  `findEntryByWallet`'s `currencyCode` preference doesn't hit in that case (mainly in
  `src/services/unhosted-wallet-service.js`). There's no effect when an address has a single record.
- **Not changed**: the counterparty confirmation page (counterparty-confirm web page) and the admin pages still
  display the assetId; the ETH / USDT defaults prefilled in front-end forms; `cryptoChain || ''` in
  `direct-submission-service.js` (an empty chain submits an empty string).
- With empty tables AND Fireblocks temporarily unavailable, conversion falls back to the built-in native-asset
  table (ETH, BTC, TRX, SOL, XRP, BNB, POL and the testnet counterparts); everything else passes through
  unchanged.

---

## 9. Related files

| File | Purpose |
|---|---|
| `src/services/asset-code-service.js` | Conversion, lookup order, full refresh, weekly scheduler, single-asset lookup, status; full comments in its header |
| `src/services/asset-catalog-persistence-service.js` | SQL for the three tables |
| `modules/src/_shared/asset-resolver.js` | The exit hook (the modules don't depend on Fireblocks; returns the input unchanged by default) |
| `modules/src/travel-rule/travel-rule.service.js` | Outbound Branch 1/2, inbound After Deposit / WebSDK, inbound queries, Wallet Address Book import |
| `modules/src/wallet-address/wallet-address.service.js` | Import / link a wallet to an Applicant |
| `modules/src/notification/notification.service.js` | Every email carrying a currency/chain |
| `src/services/direct-submission-service.js`, `src/routes/tr-routes.js`, `src/services/company-client-service.js` | Manual submission, manual SDK Init, wallet address book |
| `src/services/fireblocks-transaction-service.js`, `src/index.js` | `ensureAsset()` is called when a webhook arrives; startup loads the tables and starts the weekly-refresh check |
| `src/services/fireblocks-workspace-service.js`, `src/routes/fireblocks-routes.js`, `public/js/travel-rule.js` | Workspace network type: storage / endpoints / page |
| `docker/migrations/048_fireblocks_asset_catalog.sql` | Table schema and the new Workspace column |
| `tests/asset-code.test.js`, `tests/asset-catalog.test.js`, `tests/workspace-network-type.test.js` | Unit tests |
