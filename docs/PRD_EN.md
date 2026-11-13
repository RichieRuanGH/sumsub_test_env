# Product Requirements Document (PRD)

**Project**: Fireblocks × Sumsub Travel Rule Compliance Integration Platform
**Document Version**: v2.5
**Date**: 2026-07-13
**Last Updated**: 2026-08-19 (v2.5: added F-19–F-27, corrected the stale go-live checklist items and the Use Case B freeze ordering, expanded the data model to 28 tables)
**Status**: Draft
**Owner**: Richie Ruan

> **v2.5 Revision Summary** (2026-08-19, fully re-verified against code baseline `f214a4b`)
>
> This revision follows a full code-vs-documentation consistency review (see
> `docs/COMPLIANCE_REVIEW.md`). It corrects two descriptions that **directly misled compliance
> assessment**:
> 1. Section 9 previously listed freeze state / hash sync / counterparty capture as "pure in-memory
>    `Map`s that MUST be moved to durable storage before go-live" — in reality all three were
>    persisted long ago and are reloaded during startup. The old text would lead a reader to the
>    incorrect conclusion that the system is not yet fit to launch.
> 2. Section 2.2's Use Case B recorded the inbound steps as "submit TR → freeze". The 2026-08-18
>    race-condition fix moved the freeze to **before** TR submission; the old ordering describes
>    precisely the flow that was known to be defective.
>
> Also adds F-19–F-27 (8 previously undocumented capabilities), expands the data model from 8 to 28
> tables, and the API reference from ~40 to ~90 endpoints.

---

## 1. Background & Objectives

### 1.1 Business Background

Cryptocurrency regulators require Virtual Asset Service Providers (VASPs) to disclose originator and beneficiary identity information for cross-institution asset transfers — commonly known as the **Travel Rule (FATF Recommendation 16)**. In the current workflow, Fireblocks handles on-chain transaction execution as an institutional-grade digital asset custody platform, while Sumsub provides KYC/KYT and Travel Rule data collection services as a RegTech platform. These two systems currently lack an automated integration.

**Core Pain Points**:
- After Fireblocks completes a transaction, the compliance team must manually initiate the Travel Rule process in Sumsub — this is inefficient and prone to omissions
- Users receive no real-time notification when a transaction occurs, and must manually access the Sumsub SDK link to complete Travel Rule confirmation
- **No compliance interception mechanism for inbound transactions**: once an on-chain deposit lands, if the counterparty VASP did not accompany it with Travel Rule data, the funds have already arrived and the compliance team has no way to force a data exchange
- Applicant creation used a single uniform Level, without differentiating KYC/KYB due-diligence depth by customer type (individual vs. company)

### 1.2 Product Goals

Build a **webhook-driven automated compliance middleware** that achieves:

| Goal | Description |
|------|-------------|
| Auto-trigger | Automatically invoke the Sumsub Travel Rule API when a Fireblocks transaction occurs |
| User notification | Send the Sumsub WebSDK confirmation link to the relevant user via email |
| **Inbound asset freeze** | Automatically freeze the Fireblocks transaction when inbound funds arrive without Travel Rule data, and unfreeze once compliance review completes |
| **Segmented KYC/KYB** | Automatically match the appropriate due-diligence Level by customer type (individual / company) |
| Dual-environment support | A single codebase supports switching between Sandbox and Production environments |
| Observability | Provide a webhook event log panel and API debugging tools for development and operations |

### 1.3 Success Metrics (KPI)

- Automatic Travel Rule trigger rate ≥ 99% upon transaction creation
- Email delivery to user ≤ 30 seconds after transaction creation
- Webhook signature verification coverage = 100% (prevents forged events)
- 100% freeze-trigger rate for inbound transactions missing Travel Rule data (funds must never be movable before compliance clearance)

---

## 2. User Roles & Use Cases

### 2.1 User Roles

| Role | Description | Primary Entry Point |
|------|-------------|---------------------|
| **End User** | Customers performing crypto deposits/withdrawals | Travel Rule / KYC confirmation link in email |
| **Compliance Ops** | Monitors Travel Rule compliance status; handles freeze/rejection exception cases | Sumsub Cockpit, FB Webhook event panel |
| **Developer** | Integration debugging; testing Webhooks and APIs | API Tester, Test Cases, Travel Rule test page |
| **System Administrator** | Deploys, configures, and monitors system health | Docker Compose, logs, health check endpoint |

### 2.2 Core Use Cases

#### Use Case A: Outbound Transaction — Main Flow

```
Fireblocks executes an outbound transaction
       ↓
POST /api/fireblocks/webhook  (real webhook)
       ↓
System parses transaction info (amount, wallet addresses, asset type)
       ↓
Check/create the sender Applicant (shared by Branch 1/2; identity comes
straight from the Sumsub response)
       ↓
Look up whether a persisted counterparty identity/VASP profile already
exists for this "sender Applicant + counterparty wallet" pair
       ↓
        ┌──────────────────────────┬──────────────────────────────┐
        │ Branch 1 (fully automated)│ Branch 2 (WebSDK collection) │
        │ Profile already on file   │ No known counterparty profile│
        ↓                          ↓                              │
Skip the SDK, submit the full   Generate WebSDK Token             │
TR directly (sender + counter-  (KYC Level by customer type)      │
party identity, VASP included)      ↓                             │
        ↓                       Send email to user                │
Register a pending on-chain     (with SDK confirmation link)      │
hash-sync entry                     ↓                             │
                              User clicks link → completes Travel │
                              Rule confirmation                    │
                                     ↓                             │
                              Sumsub approves → the identity +     │
                              VASP just collected is automatically │
                              captured and persisted (the next     │
                              outbound transfer for the same       │
                              sender/counterparty pair will hit    │
                              Branch 1)
       ↓ (shared by both branches)
Once the outbound transaction confirms on-chain, the on-chain hash is
synced back to the corresponding Sumsub record
```

#### Use Case B: Inbound Transaction — After Deposit Compliance Interception

```
Fireblocks receives an external inbound transaction
       ↓
System identifies direction as inbound (external address → our Vault)
       ↓
Step 0: Counterparty precheck match (see F-19) — look up
        travel_rule_incoming_requests for an Incoming Transfer Request the
        counterparty VASP initiated BEFORE the on-chain transfer
        ├─ matched, ownership confirmed + approved → compliance check already
        │    completed before funds arrived → release, no freeze, no submission
        ├─ matched but unconfirmed/rejected/pending → the counterparty sent funds
        │    despite a failed check → freeze immediately + compliance_flag, escalate
        └─ no match → fall through to the After Deposit self-initiated flow below
       ↓
Step 0b: Company client / counterparty directory match (see F-16, F-18)
  Recipient address matches a registered company client (KYB approved)
    → reuse its already-reviewed identity instead of a new anonymous Applicant
  Sender address matches the counterparty address book
    → attach the registered counterparty identity + VASP internalId
       ↓
Step 1: Dedup check — if the on-chain hash (txHash) is known, query Sumsub by it
        alone (the reliable unique key); otherwise require both the sender and
        beneficiary wallet plus the amount (±1 tolerance) to check for an
        existing inbound TR record
       ↓ not found
Step 2: ⚠️ Freeze the Fireblocks transaction FIRST
        (POST /v1/transactions/{txId}/freeze) — the freeze must happen before any
        call that could trigger a Sumsub webhook, see "Freeze ordering" below
       ↓
Step 2a: Attempt direct API creation
         (POST /resources/applicants/{applicantId}/kyt/txns/-/data,
          type=travelRule, direction=in)
       ↓ failure (missing on-chain hash / KYB not passed / other HTTP error)
Step 2b: Fall back to WebSDK — check/create Applicant + generate
         inbound WebSDK Token
       ↓
Step 3: Backfill the applicantId / kytTxnId — only known after submission —
        onto the freeze record already registered in Step 2
       ↓
Step 4: Send an email only when a real SDK link was produced (sdk_created).
        A successful direct API submission (created) no longer sends a
        content-free "received/processing" notice (changed 2026-08-10)
       ↓
Sumsub completes the compliance review and pushes a webhook:
  applicantKytTxnApproved → automatically unfreeze the transaction
  applicantKytTxnRejected → keep frozen, flag for manual handling
  applicantKytOnHold      → keep frozen; if the sender resolves to a registered company client
                            (or a persisted generic-branch transaction record), automatically
                            generate and send a verification/confirmation link (see F-17,
                            not limited to the Unhosted Wallet case)
```

**⚠️ Freeze ordering (2026-08-18 race-condition fix, corrected in v2.5)**

The freeze **must** complete before TR submission. Both the documentation and the implementation
through v2.4 did the reverse — submit first, freeze after — which contained a race that was
reproduced in practice: Sumsub can finish reviewing and push `applicantKytTxnApproved` back almost
instantly after receiving a submission (easy to hit in sandbox, or with an auto-review rule
configured). If that webhook beats our own freeze API call, `freeze-coordinator-service.js` finds
nothing registered in `freeze-store` yet, logs "no matching freeze record, no action needed", and
moves on. The freeze then actually takes effect moments later, with no subsequent event left to
re-trigger the unfreeze check — **leaving the transaction frozen permanently**.

The current implementation moves the freeze ahead of every call that could trigger a Sumsub webhook
and uses the `fb:{fbTxnId}` prefix key as the most reliable matching path, closing the window at the
root: no matter how fast Sumsub reviews, our own `freeze-store` registration is already in place.
Implemented in `services/fireblocks-transaction-service.js`, Step 2.

#### Use Case C: Applicant Check/Create (KYC/KYB)

```
Input userId (Sumsub externalUserId) + customer type (individual/company)
       ↓
Look up whether an Applicant already exists
       ↓ exists                          ↓ does not exist
   Reuse directly                Create by type:
       │                         Individual → Level 1: OTC_MS 10.07.26
       │                         Company    → basic-kyb-level OTC
       └───────────────┬──────────────────┘
                       ↓
            Generate KYC/KYB WebSDK AccessToken
                       ↓
            Frontend launches the WebSDK to complete
            identity / due-diligence verification
```

This Applicant record is subsequently forced to be reused by the outbound Travel Rule flow (via an explicit `applicantId`), ensuring TR confirmation uses the exact same Applicant filled with real information — never an auto-created blank/placeholder record.

#### Use Case D: Manual Test Trigger

- ~~Developers can simulate Webhook events via `/api/fireblocks/test/outbound` and `/api/fireblocks/test/inbound`~~
- **⚠️ Changed in v2.5: both mock endpoints were removed on 2026-08-19** (along with the `npm run test:mock` CLI). They invoked the exact same processing chain as the real webhook, with the transaction ID, recipient email and other fields supplied entirely by the caller — able to freeze any real transaction, email a WebSDK link to any address, and write compliance records into the production Sumsub account; meanwhile the "prohibit test endpoints in production" mitigation the risk table long promised was never implemented in code. See `COMPLIANCE_REVIEW.md` C-03
- **Use instead**: a webhook redelivery from the Fireblocks side (keeps full signature verification — closest to production), `POST /api/tr/direct-submit` (manual outbound direct submission), `POST /api/tr/txns/inbound` (manual inbound check, Step B)

---

## 3. Functional Requirements

### 3.1 Core Feature Modules

#### F-01: Fireblocks Webhook Reception & Verification

- Receive Fireblocks-pushed Webhook events (compatible with both new `eventType` format and legacy `type` format)
- Verify the `fireblocks-signature` header using RSA-SHA512 public key; reject invalid requests
- Return HTTP 200 immediately and process business logic asynchronously (prevents Fireblocks from retrying on timeout)
- Only process `TRANSACTION_CREATED` / `transaction.created` events with `operation=TRANSFER`

**Endpoint**: `POST /api/fireblocks/webhook`

#### F-02: Transaction Info Parsing & Direction Detection

- Extract from Webhook `data` field: sender wallet, receiver wallet, amount, asset type, transaction ID
- **Direction is determined by `source.type` / `destination.type`**:
  - `source.type` is `VAULT_ACCOUNT` (belongs to this workspace) → outbound
  - `source.type` is an external type (`UNKNOWN` / `ONE_TIME_ADDRESS` / `EXTERNAL_WALLET`, etc.) and `destination.type` is `VAULT_ACCOUNT` → inbound
- Wallet address resolution priority:
  1. `data.sourceAddress` / `data.destinationAddress` (directly provided)
  2. Call Fireblocks REST API to look up Vault address (requires `FIREBLOCKS_API_KEY` configuration)
  3. `data.source.walletId` / `data.destination.walletId` (fallback)
- User email extraction: if `customerRefId` contains `@` it is used as the email; otherwise `DEFAULT_NOTIFY_EMAIL` is used

#### F-03: Outbound Travel Rule Dual-Branch Processing

**Branch 1 (Fully Automated Direct Submission — redesigned in v2.3)**
- Trigger condition: this system has already persisted a counterparty identity + VASP `internalId` profile for this specific "sender Applicant + counterparty wallet" pairing (see F-13) — in essence, the sender and this counterparty have already completed one full Travel Rule round-trip via Branch 2
- Action: skip the SDK and call `POST /resources/applicants/{applicantId}/kyt/txns/-/data` to submit a complete Travel Rule record containing both the sender's identity (from its own Applicant record, no extra DB lookup needed) and the counterparty's persisted identity + VASP
- No user action required; compliance record is created automatically; on success, a pending entry is registered for on-chain hash sync (see F-12)
- **v2.3 change note**: the v2.2-and-earlier Branch 1 decided based on "does the sender wallet address already have an existing record in Sumsub KYT" and submitted a flat request body to `POST /resources/kyt/txns` — that logic didn't match Sumsub's official fully-automated scheme's trigger condition, submission endpoint, or request-body shape, and has been fully retired in v2.3 in favor of the logic above

**Branch 2 (WebSDK Guided)**
- Trigger condition: no persisted identity profile yet exists for this "sender Applicant + counterparty wallet" pairing (includes first-time outbound transfers, or a brand-new counterparty wallet)
- Actions:
  1. Check/create a Sumsub Applicant (`externalUserId` = Fireblocks userId; KYC/KYB Level auto-selected by customer type, see F-11)
  2. Call `POST /resources/tr/sdk/init` to generate a WebSDK Token
  3. Send a notification email to the user containing the SDK link
  4. Register a pending counterparty-profile-capture entry (see F-13), so once Sumsub approves the review, the profile is automatically persisted for the next transfer between this pair to hit Branch 1
- User must click the link in the email and complete the Travel Rule information form in the Sumsub WebSDK

#### F-04: Inbound After Deposit Compliance Interception + Asset Freeze (Core New Capability)

As the beneficiary VASP, when an on-chain deposit arrives without an accompanying Travel Rule data exchange, the system proactively initiates an after-the-fact review and freezes the funds until it clears:

1. **Dedup check**: `findInboundTxn(paymentTxnId, beneficiaryWallet, env, { counterpartyWallet, amount })` queries Sumsub for an existing inbound TR record, avoiding duplicate creation. Query strategy (per Sumsub's "Find specific TR transactions" reference):
   - If `paymentTxnId` is known, it is trusted as the reliable unique key and used alone (plus the fixed `type=travelRule` / `direction=in` filters) — no wallet or amount filters are layered on top
   - If `paymentTxnId` is unavailable, the sender wallet (`data.counterparty.paymentMethod.accountId`), beneficiary wallet (`data.applicant.paymentMethod.accountId`), and amount are all required; the amount uses a range filter (`data.info.amount__gte`/`__lte`) with **±1 tolerance**, not an exact match. If any of the three is missing, the dedup check is skipped and treated as "not found" (better to risk a duplicate creation than a false-positive match against an unrelated transaction)
2. **Submission**:
   - First attempts the direct API: `POST /resources/applicants/{applicantId}/kyt/txns/-/data` (`type=travelRule`, `direction=in`) — the exact same Submit Transaction endpoint as outbound Branch 1, requiring the Applicant to be resolved/created first to obtain `applicantId`; `info.paymentTxnId` (the on-chain hash) is required, and this path is skipped entirely when it's missing
   - **Corrected 2026-08-08**: this doc previously claimed the bare endpoint `POST /resources/kyt/txns` was used and required the Travel Rule rule pack to be enabled in the Dashboard — that was inaccurate. The real cause was that the endpoint/body shape itself didn't match the official docs ([After Deposit: Create Incoming Data Exchange](https://docs.sumsub.com/docs/after-deposit-create-incoming-data-exchange)) — the bare endpoint was the same shape already judged wrong and deprecated for outbound Branch 1 back in v2.3. Fixed to the correct shape above and verified against a real sandbox account (successfully created a record) — no Sumsub-side permission enablement is needed.
   - When the direct API fails for other reasons (e.g. a missing on-chain hash, KYB not yet approved), falls back to the WebSDK approach: check/create the Applicant, then call `POST /resources/tr/sdk/init` (`direction=in`) to generate a confirmation link
3. **Freeze**: Only when a TR record is successfully created (either direct submission or WebSDK — the `existing` case does not trigger a freeze), call the Fireblocks `POST /v1/transactions/{txId}/freeze` API to freeze the inbound transaction
4. **Notification**: Send a notification email to the beneficiary (with a confirmation link if the WebSDK path was used)

**Freeze/unfreeze state tracking**:
- Uses the `services/freeze-store.js` in-memory Map with a dual-key strategy (`sumsub_trTxnId` and `'app:' + applicantId` both point to the same entry), supporting later state updates from either the direct-API or WebSDK path
- Sumsub pushes `applicantKytTxnApproved` → automatically calls `POST /v1/transactions/{txId}/unfreeze`
- Sumsub pushes `applicantKytTxnRejected` → keeps the transaction frozen, records `trRejectedAt`, and flags it for manual handling
- **Important limitation**: the Fireblocks freeze API only supports inbound transactions; calling it on an outbound transaction returns HTTP 400 (`code: 1434`) — fully consistent with this feature being scoped to inbound only

#### F-05: Sumsub Webhook Reception

- Receive Travel Rule / KYC status change events pushed by Sumsub
- Verify `x-payload-digest` signature using HMAC-SHA256
- Cache the most recent 50 events in memory for frontend polling
- `applicantKytTxnApproved` / `applicantKytTxnRejected` events drive the freeze/unfreeze logic described in F-04

**Endpoint**: `POST /api/tr/webhook`

#### F-06: Email Notification

- Outbound Branch 2 / Inbound WebSDK fallback: send an HTML email with the WebSDK confirmation link (configurable TTL, default 1 hour)
- Inbound without WebSDK (direct API succeeded): send a plain transaction notification email (no link)
- Supports email resend: `POST /api/fireblocks/resend-email` (supports both inbound and outbound, auto-selecting the correct token-regeneration path by direction)
- Email service connects via SMTP (development environment uses Mailtrap sandbox)

#### F-07: Sumsub API Proxy

- Provides a generic API proxy endpoint so that the frontend does not need to handle signing
- Supports GET / POST / DELETE / PATCH methods
- Automatically selects credentials based on the `env` parameter (`sandbox` / `production`) in the request

**Endpoint**: `POST /api/tr/proxy`

#### F-08: Travel Rule / KYC Frontend Page

- Embeds the Sumsub WebSDK (loaded via `<script>` tag with `sns-websdk-builder.js`)
- **Step 0: Applicant check/create (KYC)** — individual/company type toggle, auto-matched KYC/KYB Level by type, a dedicated KYC WebSDK launch entry point
- **Steps 1-3: Outbound Travel Rule** — forces reuse of the Applicant confirmed in Step 0 (see F-11); launches the Travel Rule WebSDK after obtaining the TR SDK Token
- Supports Sandbox / Production environment switching
- Displays real-time Sumsub / Fireblocks Webhook event logs (including freeze/unfreeze/status badges)
- Plain static HTML + vanilla JS (no build step); page logic has been extracted from inline `<script>` blocks into standalone files under `public/js/*.js` (page structure and behavior unchanged — only the code organization changed, see Integration Guide Section 6)

**Page**: `/travel-rule.html`

#### F-09: Developer Tools

| Tool | Path | Function |
|------|------|----------|
| API Tester | `/api-tester.html` | Visual interface to call all backend APIs; view request/response |
| Test Cases | `/test-cases.html` | Pre-built test scenarios; one-click execution with result validation |
| ~~Simulate Outbound~~ | ~~`POST /api/fireblocks/test/outbound`~~ | **Removed 2026-08-19**, see the note below this table |
| ~~Simulate Inbound~~ | ~~`POST /api/fireblocks/test/inbound`~~ | **Removed 2026-08-19**, see the note below this table |
| Freeze record recovery | `POST /api/fireblocks/freeze/register` | Manually re-register a freeze entry after a service restart wipes in-memory state, so unfreeze can still be driven by later Sumsub webhooks |
| ~~CLI Test Script~~ | ~~`npm run test:mock`~~ | **Removed 2026-08-19** alongside the endpoints above (`scripts/test-mock-tr.js`) |

### 3.2 Supporting Features

#### F-10: Health Check / Metadata

- `GET /health` returns service status and Sumsub credential configuration state
- `GET /api/tr/meta` returns the list of available environments and Travel Rule Level names, enabling the frontend to render the environment selector

#### F-11: Applicant KYC/KYB Segmentation (Core New Capability)

- Supports both Individual and Company applicant types, auto-matching the appropriate KYC/KYB Level at creation time:
  - Individual → `Level 1: OTC_MS 10.07.26`
  - Company → `basic-kyb-level OTC`
  (Both overridable via the `KYC_LEVEL_INDIVIDUAL` / `KYC_LEVEL_COMPANY` environment variables, and fully independent from the Travel Rule `trLevelName`)
- Reuses existing Applicants (looked up by `externalUserId`), avoiding duplicate creation
- Dedicated KYC/KYB WebSDK AccessToken endpoint: `POST /api/tr/kyc/access-token`
- **Applicant binding enforcement**: the outbound Travel Rule flow (`/api/tr/init/out`) accepts an explicit `applicantId` confirmed in Step 0, forcing reuse of that exact record instead of re-deriving/re-creating by `userId` — eliminating the risk of the TR flow silently diverging onto a different, auto-created Applicant than the one the tester believes was used
- **KYC Applicant persistence**: an Applicant genuinely newly created by this system (not reused) is written to the `travel_rule_applicants` table once both the Sumsub `applicantCreated` confirmation and `applicantReviewed` approval (`reviewAnswer=GREEN`) webhooks have arrived, backing `GET /api/tr/applicants` for the frontend's sender/counterparty dropdown; the database being unconfigured or the write failing degrades silently and never affects Applicant creation itself

#### F-12: Outbound On-Chain Hash Sync (New in v2.3)

Once an outbound transaction confirms on-chain, its blockchain transaction hash is synced back to the corresponding Sumsub Travel Rule record, closing the compliance loop of "submit TR → user confirms → on-chain execution → hash sync-back":

- After a successful Branch 1 or Branch 2 submission, a pending sync entry is registered (Branch 1 already knows the Sumsub record ID at this point; Branch 2 needs to wait for the `applicantKytTxnCreated` webhook to fill it in)
- Once Fireblocks pushes a `TRANSACTION_STATUS_UPDATED` (`status=COMPLETED`) event, the on-chain hash is extracted and `PATCH /resources/kyt/txns/{kytTxnId}/data/info` (body `{ paymentTxnId: <txHash> }`) is called to sync it back
- The sync only fires once both async conditions are met (Sumsub record ID known + on-chain hash known); this is a plain in-memory map, so a service restart requires manually patching the record via `POST /api/tr/proxy`
- **✅ Corrected in v2.5: the previously recorded "PATCH returns 404, suspected to need account-side enablement" was a misdiagnosis and no longer applies.** The old implementation called `PATCH /resources/kyt/txns/{id}/data` with body `{ txnHash }` — **both the path and the field name were wrong**: the official field is `info.paymentTxnId` (the same field used when creating the record) and the endpoint is `PATCH .../data/info`. Fixed 2026-08-08 (commit `26359ec`); no Sumsub-side enablement is or ever was required
- **Failure handling**: on any sync failure the `travel_rule_hash_sync_pending` row is marked `status='failed'` with `last_error`, **kept rather than deleted, and never automatically retried**; the TR record itself is unaffected. **⚠️ Note: the completion notification email (F-25) sits inside the same try-block, after the sync, so a sync failure silently suppresses it too** — compliance operations receive no signal at all. Manual recovery via `PATCH /api/tr/txns/:txnId/hash`

#### F-13: Automatic Outbound Counterparty Profile Capture (Supports F-03 Branch 1, New in v2.3)

Branch 2's WebSDK flow already collects the counterparty's (beneficiary's) identity and VASP information, but historically this was never persisted, forcing every outbound transfer through the SDK again. v2.3 adds an automatic capture mechanism:

- After a Branch 2 submission, a pending capture entry is registered (linked to the sender Applicant and counterparty wallet)
- Sumsub pushes `applicantKytTxnCreated` → fills in the Sumsub record ID
- Sumsub pushes `applicantKytTxnApproved` (review passed) → fetches the full Travel Rule record, extracts the counterparty's identity (name/company name) and VASP `internalId`, writes to `travel_rule_counterparty_profiles`
- The next outbound transfer for the same "sender Applicant + counterparty wallet" pairing will hit F-03 Branch 1 and skip the SDK entirely
- Database unavailability, a KYT record missing counterparty fields, or a write failure all degrade silently, without affecting freeze/unfreeze coordination or other webhook handlers running in parallel

#### F-14: Wallet Address Whitelist Management (New in v2.3, Standalone Capability)

Integrates with the Sumsub Wallet Address Book, supporting bulk import of wallet addresses and linking them to existing Applicants, for automating inbound Travel Rule data transfer:

- `POST /api/wallet/import`: bulk-import wallet addresses into the whitelist (max 10,000 per batch; supports either plaintext addresses or SHA-256 hashes)
- `POST /api/wallet/applicants/:applicantId/link`: link a wallet address to a specific Applicant
- Prerequisites (all configured on the Sumsub Dashboard): the account must be registered as a VASP; after linking, Automated Wallet Ownership and Applicant Data Confirmation must be enabled under Travel Rule Settings
- This feature is fully decoupled from the existing Travel Rule / KYC / Fireblocks business flows and currently has no automatic caller — available to wire up as needed

#### F-15: Local VASP Directory Cache (New in v2.3, Standalone Utility)

Caches the Sumsub VASP directory locally (`travel_rule_vasp_cache` table) for future manual/frontend VASP selection:

- `POST /api/tr/vasps/refresh`: paginates through the full Sumsub VASP list and refreshes the local cache
- `GET /api/tr/vasps`: fuzzy name search against the local cache
- **Not a hard dependency**: the counterparty VASP `internalId` captured automatically by F-13 comes directly from the completed KYT record, independent of this cache table

#### F-16: Outbound Travel Rule Automation · Scenario 1 (Our Company Client → External Company Client, New in v2.4)

The first of four planned outbound automation scenarios: the KYB identity and Fireblocks Vault ownership of our own company clients are pre-registered manually. When an outbound Fireblocks webhook arrives, the sender is identified automatically by Workspace + Vault Account / address, without relying on F-02's dynamic `customerRefId` derivation, and the Travel Rule submission is completed as automatically as possible. On a match against a registered client, this scenario takes full ownership of the transaction; on no match, it is entirely unaffected and falls back to F-03's existing generic Branch 1/2 flow.

- **Client registration**: `POST /api/company-clients` manually enters the KYB fields (`type=company`/`nameType`/`fullName`/`fullNameEn`/`address.country`/`ceo`/`residenceCountry`), calls Sumsub to create the company Applicant, and records the `applicantId`
- **Vault/payment binding**: `POST /api/company-clients/:id/vaults` binds the client's Fireblocks Vault Account / address to the local registry, and calls Sumsub `POST /resources/applicants/{id}/payments` (reusing F-14's `linkWalletToApplicant`) to link it to that client's Applicant
- **Automated matching and submission**: on an outbound webhook, matches a registered client by `(workspaceId, vaultAccountId)` first, falling back to `(workspaceId, address)`. On a match where the client **already has a `sumsub_applicant_id`** (written the moment client registration succeeds, independent of the KYB outcome below):
  - An existing counterparty profile (F-13) → submits directly via the Sumsub existing-applicant API, fully automated, skipping the SDK
  - No counterparty profile → falls back to F-03 Branch 2's WebSDK flow, with the link emailed to the client's `notify_email`
  - Client matched but has no `sumsub_applicant_id` yet (client registration itself hasn't completed) → submission is deferred and logged as `matched_no_applicant`, no freeze, no error, retried on the next transaction

  > **⚠️ Corrected in v2.5**: this entry previously described the gate as "KYB already approved," with the third branch reading "KYB not yet approved → `matched_kyb_pending`" — that description is stale. The code comment states plainly: *"KYB review outcome is no longer a precondition gate for outbound automation … kyb_status now only surfaces review progress on the 'Company Client Management' list, no longer gating this module's automation flow"* (`company-outbound-service.js`, adjustment confirmed by the user). The actual gate is **whether the client has a `sumsub_applicant_id`**, independent of the KYB review outcome (`approved`/`pending`/`rejected`) — once the Applicant exists, submission proceeds automatically (direct or WebSDK) regardless of where KYB review stands. **The inbound side is unaffected**: F-04 Step 0's identity reuse for a registered client still requires `kyb_status === 'approved'` (unchanged in `fireblocks-transaction-service.js`) — this correction applies to outbound Scenario 1 only.
- **Outcome notification**: once Sumsub returns `applicantKytTxnApproved`/`applicantKytTxnRejected`, an outcome notification email is sent to that client's `notify_email` (configured per client, not the global `DEFAULT_NOTIFY_EMAIL`)
- **Monitoring panel**: a new "🏢 Company Outbound Automation" tab in `travel-rule.html`, with three sub-panels — client management, Vault/payment binding, and automation event monitoring (`travel_rule_automation_events` table; the `scenario` column is reserved for the three remaining scenarios)

#### F-17: Outbound/Inbound On-Hold Auto-Remediation (New in v2.4, scope description corrected in v2.5)

After a Travel Rule submission, Sumsub may move a transaction to `applicantKytOnHold` — most
commonly because VASP Attribution didn't identify a counterparty VASP and judged the wallet
unhosted, requiring an external WebSDK verification link sent to the sender to prove ownership of
the receiving wallet ([official flow](https://docs.sumsub.com/docs/unhosted-wallet-verification));
but Sumsub can also place a transaction on hold for other reasons (asking the sender to
reconfirm/supply transaction information, etc.). The full Unhosted Wallet flow has been verified
against a real sandbox account (Section 3.22 of `docs/INTEGRATION_GUIDE.md` records the complete
request/response examples).

> **⚠️ Corrected in v2.5**: the file implementing this is still named
> `unhosted-wallet-service.js` (the original name), but its trigger scope was widened on 2026-08-08
> (before this document's v2.5 verification pass) to cover **any on-hold reason**, no longer
> requiring the Unhosted Wallet tag — and to cover **both outbound and inbound**. The title and
> description below have been corrected accordingly. At submission time (Branch 1/2, F-16 Scenario
> 1), Sumsub's response `status` is never inspected — `created` and `onHold` both count as a
> successful submission; whether a hold actually occurred is determined entirely by this separate
> webhook.

- **Trigger scope**: on `applicantKytOnHold`, fetches `GET /resources/kyt/txns/{id}/one` and enters
  this flow whenever `direction` is `out` or `in`. For inbound, **only** the self-initiated "After
  Deposit" scenario is handled (F-04's fallback path when no counterparty precheck record matches)
  — an inbound precheck actively initiated by the counterparty VASP (a matching row exists in
  `travel_rule_incoming_requests`) goes through an entirely different compliance-review flow,
  already handled separately by that table's own processor (which only updates a DB status, never
  generates a link or sends an email); the two run in parallel without interference
- **Generating the verification link (two tiers, tried in order)**:
  1. Prefer the official Unhosted Wallet flow — takes `scoringResult.applicantActions[].applicantActionId` → `GET /resources/applicantActions/{actionId}/one` to get `review.levelName` → `POST /resources/sdkIntegrations/levels/{levelName}/websdkLink` to generate the external link; skipped (no new link generated) when the action's `review.reviewStatus` is already `completed` (the same wallet was verified before and Sumsub cached the result)
  2. When no usable `applicantAction` is found (meaning the hold isn't a wallet-ownership-verification case, but some other reason), falls back to calling `POST /resources/tr/sdk/init` directly (the same endpoint outbound Branch 2 uses) to generate a generic confirmation link
- **Recipient resolution (three paths, tried in order)**: checks F-16's `travel_rule_automation_events` first (company-outbound automation scenario) for `notify_email`; falling back to `travel_rule_fireblocks_transactions` (F-02's generic Branch 1/2 scenario, looked up by `tr_txn_id` for `user_email`); falling back further to a reverse lookup of the registered company clients table by the KYT record's `externalUserId` for `notify_email` (covers the "direct submit" panel and other entry points the first two paths can't find). **When none of the three resolves, the notification is silently skipped** (logged only, no alert) — the TR record itself is unaffected, but no notification goes out automatically, requiring compliance staff to generate and resend manually from the page; this is the one non-fully-automated gap in this remediation flow, most likely when the sender is neither a registered company client nor had its submission record successfully persisted (e.g. a database outage at submission time)
- **De-duplication**: an in-process Set (lost on restart) plus a persistent check (queries `travel_rule_status_events` before sending, for an existing `websdk_link` row for this `kytTxnId`, whether generated automatically by this flow or manually by compliance staff) — doubly guards against duplicate sends from Sumsub webhook redelivery or a restart window
- **Bundled fix**: to make the fallback lookup above actually work, fixed generic Branch 1 (`direct_submit`)'s return value, which was missing a top-level `trTxnId` and left `tr_txn_id` permanently empty in persistence; also backfilled the previously-missing `tr_txn_id` write in Branch 2's `applicantKytTxnCreated` callback
- **Outcome closure**: verification pass/fail still lands as `applicantKytTxnApproved`/`applicantKytTxnRejected`, reusing F-16's existing `handleKytOutcome` (outcome notification email) and `freeze-coordinator-service.js` — no new outcome-handling logic was added; on a match against the F-16 scenario, `tr_outcome` is additionally advanced to `on_hold`, which the monitoring panel's existing badge displays with no frontend changes needed

#### F-18: Counterparty Address Book (New in v2.4)

Manually maintains frequently-used counterparties' identity info, wallet address, owning Fireblocks Workspace, and linked company client, for the various outbound/inbound manual forms to select from a dropdown and auto-fill, avoiding repeated manual entry each time. Distinct in purpose from F-13's auto-captured `travel_rule_counterparty_profiles` (the compliance basis for Branch 1's full automation): this table is for manual maintenance, serving form-filling UX, and plays no part in any automated compliance decision.

- **Table**: `travel_rule_counterparty_directory` (standalone SQL file `docker/init_counterparty_directory.sql`; `company_client_id` foreign-keys into F-16's `travel_rule_company_clients`)
- **Management panel**: a new "📇 Counterparty Address Book" tab in `travel-rule.html`, with an entry form (type/identity info/wallet address/currency/chain/VASP ID/owning Workspace/linked company client/notes) + list query/delete
- **Form integration** (the core value):
  - Outbound Step 1: a new "select recipient from directory" dropdown auto-fills `counterpartyWalletAddress` (and currency/chain)
  - Direct-submit: two new dropdowns — "select sender from company clients" (reuses F-16's existing `/api/company-clients` endpoint, auto-fills all Applicant fields + the linked Vault wallet address) and "select beneficiary from directory" (auto-fills all Counterparty fields, including the VASP internalId) — both update the scenario type (`ds-scenario`) accordingly
  - Inbound check Step B: a new "select sender from directory" dropdown auto-fills `fromWallet`
- Verified against a real sandbox account: a Direct-submit request assembled from directory/company-client selections is accepted by Sumsub and produces a real Travel Rule record

#### F-19: Inbound Counterparty Precheck (Incoming Transfer Request, documented in v2.5)

Implements Sumsub's official "Check Travel Rule Transactions Sent by Counterparty VASPs" flow. This
and F-04's "After Deposit self-initiated submission" are **two parallel inbound paths**: F-04 is us
proactively opening a check after funds have landed, whereas this one is the counterparty VASP
proactively initiating a data exchange over the Sumsub network **before** the on-chain transfer — we
confirm wallet ownership, then Sumsub performs the data cross-check and returns approved/rejected.

- **Path discrimination**: when `applicantKytTxnCreated` arrives, first determine via
  `freeze-store.js` whether this `kytTxnId` is a record we created ourselves (self-initiated inbound
  freezes register the same entry under both the `trTxnId` and `app:{applicantId}` keys). A hit means
  the event belongs to the existing F-04 flow and this module stays out of it; only a miss is treated
  as a counterparty-initiated precheck.
- **Ownership confirmation**: `POST /api/fireblocks/incoming-requests/:kytTxnId/ownership` lets
  compliance staff confirm/deny that the recipient wallet is ours; the record's `needMasking` field
  determines whether beneficiary data must be returned masked.
- **Reconciliation against the real deposit**: when the real inbound webhook arrives, it is matched
  against registered precheck records by sender wallet + recipient wallet:
  - ownership confirmed + approved → **release, no freeze** (the compliance check completed before
    the funds arrived)
  - matched but unconfirmed / rejected / still pending → the counterparty sent funds despite a failed
    check, exactly the "must not be credited" scenario the official docs warn about →
    **freeze immediately + `compliance_flag`**, escalate for manual adjudication
  - no match at all → fall back to the F-04 After Deposit self-initiated flow (behavior unchanged)
- **Table**: `travel_rule_incoming_requests`; **panel**: `GET /api/fireblocks/incoming-requests`

#### F-20: Skip TR for Internal Vault Transfers Under the Same Client (documented in v2.5)

When both ends of a transfer are `VAULT_ACCOUNT`s within the same workspace and
`findClientByVaultOrAddress()` resolves **both sides to the same registered company client**, the
transfer is judged to be that client's own internal fund shuffling rather than a transfer between two
distinct entities — outside Travel Rule's scope (submitting it would only produce a meaningless
self-verification request, and could even be rejected by Sumsub for sender == beneficiary).

- The entire TR submission (outbound Branch 1/2, inbound After Deposit) is skipped, and **inbound is
  not frozen either**
- A record is still written to `travel_rule_fireblocks_transactions` with
  `action='internal_transfer_no_tr'`, preserving traceability
- A distinct action value (not `'skipped'`) is used so `fireblocks-routes.js`'s `recordEvent()`
  doesn't skip persistence outright on seeing `'skipped'`

#### F-21: Sumsub Multi-Tenant Credential Management (documented in v2.5)

Originally two static `.env` credential sets (sandbox/production); now any number of credentials can
be registered per `(clientId, env)`, letting multiple Sumsub tenants share one deployment.

- **Table**: `sumsub_credentials` — `secret_key_enc` / `webhook_secret_enc` are encrypted with
  **AES-256-GCM** before storage (see `services/credential-crypto.js`); when
  `CREDENTIAL_ENCRYPTION_KEY` is unset, encrypt/decrypt **throw outright — plaintext fallback storage
  is not permitted**
- **Endpoints**: `GET|POST /api/tr/credentials`, `PATCH|DELETE /api/tr/credentials/:id`,
  `POST /api/tr/credentials/test-connectivity`
- **Exact webhook matching**: the Sumsub webhook payload carries `clientId` + a `sandboxMode` boolean,
  so exactly one credential is located by `(clientId, sandboxMode→env)` for verification. The earlier
  approach — trying every credential's `webhookSecret` under that `clientId` to guess the environment
  — has been retired (user-confirmed rule, 2026-08-08).
- **Credential resolution priority**: manual/page-driven operations are always governed by the page's
  top-bar credential selection (`topBarCredentialId`), see `services/sumsub-credential-resolver.js`
- **Fail-fast convention**: deliberately **the opposite** of the fail-open convention used by other
  `*-persistence-service.js` files — read methods return empty and write methods throw when the DB is
  unavailable. Rationale: credentials are a required input for the main flow to resolve Sumsub
  identity, so silently skipping would risk **using the wrong credential**, which is worse than
  failing outright.

#### F-22: Fireblocks Multi-Workspace Credentials in the Database (documented in v2.5)

Migrated on 2026-08-14 from "`.key` files under `auth/` + `config/fireblocks-workspaces.json`" to
database storage. The trigger was a remote EROFS error: the deploy script mounted `auth/` read-only
and never mounted `config/` at all, so adding a Workspace either failed outright or silently
succeeded only to be lost on the next redeploy.

- **Tables**: `fireblocks_workspaces` (`secret_key_pem_enc`, also AES-256-GCM encrypted),
  `fireblocks_workspace_sumsub_bindings` (Workspace ↔ Sumsub credential binding — determines which
  Sumsub environment that Workspace's events belong to)
- **Endpoints**: `GET|POST /api/fireblocks/workspaces`, `PATCH|DELETE /api/fireblocks/workspaces/:id`,
  `POST /api/fireblocks/workspaces/:id/test-connectivity`,
  `PUT /api/fireblocks/workspaces/:workspaceId/sumsub-binding`
- **Synchronous cache**: credential resolution in `fireblocks-client.js` is a fully synchronous call
  chain, so the cache is a synchronous `Map`, awaited via `reloadCache()` in `src/index.js` before the
  server starts accepting requests
- **Backward compatibility**: lookups check the database cache first and fall back to the legacy file
  config on a miss; create/rename/delete operations only affect the database
- **Network type (added 2026-11-13)**: `fireblocks_workspaces.network_type` (`mainnet` / `testnet`), required when adding a
  Workspace and editable in the list; it decides which asset lookup set the Workspace reads/writes, see F-28 and
  `docs/ASSET_CODE_MAPPING_EN.md`; the default credentials take theirs from the `FIREBLOCKS_NETWORK_TYPE` env var

#### F-23: Login Gate & Operation Audit Log (documented in v2.5, see `docs/AUTH_AND_AUDIT_LOG.md`)

- **Login wall**: enabled when `AUTH_ENABLED=true`, built on `express-session` +
  `connect-pg-simple` (`session` table); passwords are stored as one-way **bcryptjs** hashes in
  `app_users.password_hash`. The middleware is mounted before `express.static`, so static pages
  (`travel-rule.html`, etc.) are covered too — not just `/api/*`.
- **Login-exempt allowlist**: `/health`, `/login.html`, `/auth/*`, and the two external webhooks
  (which authenticate by signature rather than session, and can't carry a browser session cookie
  anyway)
- **Idle logout**: `rolling: true` + `SESSION_IDLE_TIMEOUT_MINS` (default 5 minutes; 10 in the current
  deployment)
- **Audit log**: `app_audit_log` records every POST/PUT/PATCH/DELETE under `/api/*` (excluding the two
  webhooks, which have their own event tables; excluding GET, to avoid the table being flooded by
  high-frequency list-page reads). Request bodies are **recursively redacted** before storage (a
  `SENSITIVE_KEYS` denylist). Written asynchronously on `res.on('finish')` so it never slows the
  response.
- **Endpoints**: `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`, `GET /api/audit-log`
- **CLI**: `scripts/create-admin-user.js`, `scripts/change-password.js`

#### F-24: Runtime Configuration for Mail Mode and Levels (documented in v2.5)

Both previously required editing `.env` and restarting the process; now they are single-row database
tables plus a page toggle, taking effect immediately.

| Capability | Table | Endpoints | Notes |
|------------|-------|-----------|-------|
| Mail mode | `app_mail_settings` | `GET` / `PUT /api/mail-settings`, `PUT /api/mail-settings/real-transport` | `mode`: `mailtrap` (sandbox interception, never really delivered) or `real` (actual delivery); in `real` mode, further choose `smtp` or `graph` |
| Level config | `app_level_settings` | `GET` / `PUT /api/level-settings` | `kycLevelIndividual` / `kycLevelCompany` / `trLevelNames` (comma-separated, first entry is the active default) / `completionNotifyEmail` |

- **Graph delivery**: once a company M365 tenant disables SMTP AUTH, nodemailer's SMTP protocol simply
  can't get through; the replacement is Microsoft Graph API's `sendMail` (HTTPS + OAuth2 client
  credentials) — see `modules/src/notification/graph-mail-transport.js`
- The same-named fields in `config.js` are retained **only as fallback defaults when the database is
  unavailable**; business logic no longer reads them directly

#### F-25: Outbound Travel Rule Completion Notification Email (documented in v2.5)

Once the on-chain hash has been successfully synced/backfilled to Sumsub, a "Outbound Travel Rule
completed" notification is sent, closing the final link in the compliance loop.

- **Recipient**: `app_level_settings.completion_notify_email` — a fixed internal ops/compliance
  mailbox, **not a customer address**. When unset, sending is skipped and that is not an error
  condition.
- **Triggers**: after an automated sync-back succeeds in `tr-hash-sync-service.js`, or after a manual
  backfill via `PATCH /api/tr/txns/:txnId/hash` succeeds
- **Filter**: only fires for `direction === 'out'`
- **Implementation**: `services/tr-completion-notify-service.js` → `notification.service.js`'s
  `sendTrCompletionEmail()`

#### F-26: Fireblocks Asset-Added Monitoring & Address Intermediate Tables (documented in v2.5)

Fireblocks auto-attaches an asset the first time a Vault account / whitelisted wallet receives a given
currency, and emits an event. This system listens for both and maintains local address intermediate
tables, so wallet-address resolution on webhook arrival hits the local database rather than a live API.

- **Events monitored**: `vault_account.asset.added`, and `asset.added` for whitelisted wallets (the
  payload carries no chain/network info, so `GET /v1/assets/{assetId}` is called separately to fill
  it in)
- **Tables**: `fireblocks_vault_addresses`, `fireblocks_whitelisted_addresses`
- **Resolution order** (switched to **cache-first** on 2026-08-08): query the local intermediate table
  first (a pure local read, immune to Fireblocks rate limiting/network jitter); only on a miss fall
  back to the live API, dispatched by entity type (`VAULT_ACCOUNT` / `EXTERNAL_WALLET` /
  `INTERNAL_WALLET` each use a different endpoint)
- **Endpoints**: `POST /api/fireblocks/vault-addresses/sync`, `GET /api/fireblocks/vault-addresses`,
  `POST /api/fireblocks/vault-addresses/:id/unbind`, `POST /api/fireblocks/whitelist-addresses/sync`,
  `GET /api/fireblocks/whitelist-addresses`, `GET /api/fireblocks/vault-asset-events`,
  `GET /api/fireblocks/whitelist-wallet-events`
- **Auto-binding**: newly added asset addresses can be automatically linked to a registered company
  client / counterparty directory entry

#### F-27: Webhook Idempotent Claiming (documented in v2.5)

Fireblocks may redeliver the same event on timeout or manual operator resend (sequential redelivery),
and may also deliver two copies nearly simultaneously (concurrent duplicate delivery) — the latter
defeats a naive "check state then process" approach, since both requests can read "not yet processed"
before either writes back.

- A single atomic `INSERT ... ON CONFLICT DO NOTHING` **claims** the event
  (`fireblocks_webhook_events` table): whichever insert succeeds processes it, a failed insert
  (meaning it was already claimed) skips outright — guarding against both cases at once
- The `eventKey` is built from the event's semantic category: `create:{id}` / `completed:{id}` /
  `vault_asset:{acct}:{asset}` / `wallet_asset:{wallet}:{asset}`
- **Applies to the real webhook only** (the previously carved-out `/test/outbound` and
  `/test/inbound` mock endpoints were removed on 2026-08-19, see F-09)
- Failures are marked `error` rather than deleted (a 200 has already been returned to Fireblocks, so
  it won't redeliver on failure), keeping the row for ops troubleshooting, with no automatic retry

#### F-28: Fireblocks Asset Code → Generic Currency Code + Chain (documented 2026-11-13, see `docs/ASSET_CODE_MAPPING_EN.md`)

Fireblocks webhooks only carry the internal `assetId` (`USDT_ERC20`, `TRX_USDT_S2UZ`), while Sumsub expects the generic
currency code and chain name (`USDT` + `ETH`, `USDT` + `TRX`). The `assetId` used to be put as-is into both `currencyCode`
and `cryptoChain` on Sumsub submissions, and emails showed `USDT_ERC20` too.

- **Converted only at two exits**: request bodies sent to Sumsub (automatic/manual outbound and inbound, WebSDK, Wallet Address
  Book, linking a wallet, inbound-query filters) and emails; directory matching, whitelist conflicts, auto-bind dedup and
  database storage all keep using the raw `assetId`
- **Two public lookup sets (mainnet / testnet), stored in the database, NOT split per Workspace**: `fireblocks_asset_catalog`
  (assets: currency code, asset name, chain code, chain name), `fireblocks_blockchain_catalog` (chains),
  `fireblocks_asset_catalog_sync` (refresh record); data comes from Fireblocks `GET /v1/assets` (`displaySymbol`) and
  `GET /v1/blockchains` (`legacyId`). A restart doesn't refetch
- **The table is chosen by the Workspace's network type**: picked by hand as Mainnet / Testnet in Workspace management (no API
  probing); a wrong pick refuses to write and logs, never polluting the public tables
- **Lookup order**: public table → only when missing, a single Fireblocks asset lookup (1 asset + 1 chain request, stored when
  found) → built-in native-asset fallback → returned unchanged; the old 6-hourly full reload is gone, replaced by an automatic
  weekly refresh (the first build takes the same path), 0 requests in steady state
- **Endpoints**: `GET /api/fireblocks/asset-catalog/status` (state + cumulative request counts),
  `POST /api/fireblocks/asset-catalog/refresh` (manual refresh)
- **Migration**: `048_fireblocks_asset_catalog.sql`; existing Workspaces default to `mainnet` after the upgrade, testnet ones must be
  switched to Testnet by hand

---

## 4. Non-Functional Requirements

| Category | Requirement |
|----------|-------------|
| **Security** | Fireblocks Webhook signature verification (RSA-SHA512); Sumsub Webhook signature verification (HMAC-SHA256); Fireblocks API calls use RS256 JWT authentication; Sumsub API calls use HMAC-SHA256 signing, and special characters in query parameters (e.g. parentheses in Level names) require strict percent-encoding to avoid signature-verification failures caused by normalization differences |
| **Reliability** | Webhook returns HTTP 200 immediately to prevent timeout-triggered retries; in-memory event cache supports email resend; freeze records support a manual recovery endpoint to mitigate in-memory state loss on restart |
| **Scalability** | Sandbox/Production credentials are independent; environment switching requires no downtime |
| **Observability** | Morgan HTTP logging; structured console logs (with module prefix); Webhook event history panel (including freeze/unfreeze/TR-rejected status badges) |
| **Deployment** | One-command deployment with Docker Compose; ngrok for automatic tunneling (development only) |
| **Configuration Management** | All sensitive configuration is centralized in `.env`; never hardcoded |

---

## 5. Technical Architecture

### 5.1 System Architecture Diagram

```
┌─────────────────────────────────────────────────────────────┐
│                      External Systems                        │
│  Fireblocks Cloud ─────────────── Sumsub Cloud              │
│  (Execution/Freeze/Unfreeze) Webhook  (KYC/KYB/Travel Rule) │
└──────────────┬──────────────────────────┬───────────────────┘
               │ Webhook Push              │ API Calls / Webhook
               ▼                          ▼
┌─────────────────────────────────────────────────────────────┐
│         This System (Node.js Express, layered architecture)  │
│                                                              │
│  routes/ (HTTP layer, only parses requests/assembles responses) │
│    fireblocks-routes.js   tr-routes.js   wallet-routes.js     │
│      ↓                      ↓                ↓                │
│  webhooks/ (signature verification)                          │
│    fireblocks-signature.js   sumsub-signature.js              │
│      ↓                      ↓                                │
│  services/ (business logic layer, no Express dependency,     │
│             reusable by any caller)                           │
│    fireblocks-transaction-service.js (outbound Branch 1        │
│      fully-automated/Branch 2 + inbound After Deposit orch.)   │
│      ↓                ↓                ↓                      │
│    applicant-service.js  travel-rule-service.js  notification- │
│    (KYC/KYB Level)        (TR out/in + hash sync)   service.js │
│      ↓                ↓                ↓                      │
│    sumsub-client.js   fireblocks-client.js   freeze-store.js /│
│    (signing+requests)  (JWT+freeze/unfreeze)  fb/tr-event-log  │
│      ↓                                                       │
│    counterparty-profile-*.js / tr-hash-sync-*.js / applicant- │
│    -persistence-service.js / vasp-directory-service.js         │
│    (db-client.js → PostgreSQL, degrades gracefully if unset)   │
│      ↓                      ↓                                │
│  Sumsub API              nodemailer                            │
│                                                              │
│  GET  /travel-rule.html (frontend: Step0 KYC + TR WebSDK; JS  │
│         extracted from inline <script> into public/js/*.js)  │
│  POST /api/tr/proxy      (API proxy)                         │
│  GET  /health            (health check)                      │
└───────────────────────────┬─────────────────────────────────┘
                            │ Docker Network
               ┌────────────┼────────────┐
               ▼            ▼            ▼
          PostgreSQL       Redis       ngrok
      (KYC/counterparty    (cache/     (tunneling)
       profiles/VASP        session)
       cache, now wired up)
```

**Layered dependency direction** (one-directional, no circular references): `routes/` → `webhooks/` + `services/*-service.js` → `services/sumsub-client.js` / `services/fireblocks-client.js` / `services/db-client.js`. See Integration Guide Section 3 for the full module reference and Section 4 for "Reusing the Backend Logic Elsewhere."

### 5.2 Technology Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Node.js 20 |
| Web Framework | Express 4 |
| HTTP Client | Axios |
| Email | Nodemailer (Mailtrap sandbox / real SMTP) + Microsoft Graph API (when M365 disables SMTP AUTH), switchable at runtime |
| Database | PostgreSQL 15, 28 tables / 32 migrations (see Section 6.1 and `docs/DATABASE_MIGRATIONS.md`). **A de facto required dependency as of v2.5** — login/audit, multi-tenant credentials, Workspace credentials, runtime configuration, and freeze-state persistence all depend on it |
| Authentication | express-session + connect-pg-simple (`session` table); passwords hashed with bcryptjs |
| Cryptography | AES-256-GCM (credential encryption at rest), HMAC-SHA256 (Sumsub verification), RSA-SHA512 (Fireblocks verification), RS256 JWT (Fireblocks API auth) |
| Cache | Redis 7 (still reserved, not wired into business logic) |
| Containerization | Docker + Docker Compose |
| Public Tunneling | ngrok (development only) |
| Frontend SDK | Sumsub Web SDK (CDN-loaded) |

---

## 6. Data Model

### 6.1 Database Tables (PostgreSQL)

**users table, verification_results table** (early legacy tables, currently unused by the Travel Rule business flow)

| Field | Type | Description |
|-------|------|-------------|
| id | SERIAL PK | Auto-increment primary key |
| user_id | VARCHAR(255) UNIQUE | Sumsub externalUserId |
| email | VARCHAR(255) | User email address |
| created_at | TIMESTAMP | Record creation time |

| Field | Type | Description |
|-------|------|-------------|
| id | SERIAL PK | Auto-increment primary key |
| user_id | VARCHAR(255) FK | References users table |
| status | VARCHAR(50) | Review status |
| review_result | TEXT | Detailed result JSON |
| created_at | TIMESTAMP | Record creation time |

**travel_rule_applicants table** (new in v2.3, backs F-11 KYC Applicant persistence; only written once both the `applicantCreated` and `applicantReviewed` (GREEN) webhooks confirm)

| Field | Type | Description |
|-------|------|-------------|
| id | SERIAL PK | Auto-increment primary key |
| sumsub_applicant_id | VARCHAR(64) UNIQUE | Sumsub Applicant ID |
| external_user_id | VARCHAR(255) | This system's userId |
| applicant_type | VARCHAR(20) | `individual` / `company` |
| level_name | VARCHAR(255) | KYC/KYB Level used at creation |
| env | VARCHAR(20) | `sandbox` / `production` |
| info | JSONB | firstName/lastName/companyName/country, etc. |
| review_status | VARCHAR(20) | defaults to `approved` |
| approved_at | TIMESTAMP | Approval timestamp |

**travel_rule_counterparty_profiles table** (new in v2.3, backs F-13 automatic outbound counterparty profile capture — the core input for F-03 Branch 1's fully-automated submission)

| Field | Type | Description |
|-------|------|-------------|
| id | SERIAL PK | Auto-increment primary key |
| applicant_id | VARCHAR(64) | Sender's (our customer's) Sumsub Applicant ID |
| sender_wallet_address | VARCHAR(255) | Sender's wallet |
| counterparty_wallet_address | VARCHAR(255) | Counterparty wallet (jointly unique with applicant_id) |
| counterparty_type | VARCHAR(20) | `individual` / `company` |
| counterparty_info | JSONB | Counterparty firstName/lastName or companyName |
| counterparty_vasp_internal_id | VARCHAR(64) | Counterparty VASP internalId (captured from the completed KYT record) |
| currency_code / crypto_chain | VARCHAR(20) | Currency/chain |
| env | VARCHAR(20) | `sandbox` / `production` |

**travel_rule_vasp_cache table** (new in v2.3, backs F-15; standalone utility, not a dependency of the core submission flow)

| Field | Type | Description |
|-------|------|-------------|
| internal_id | VARCHAR(64) PK | VASP internalId |
| name | VARCHAR(255) | VASP name |
| raw | JSONB | Raw data as returned by Sumsub |
| synced_at | TIMESTAMP | Last sync timestamp |

All three new tables follow the same fail-open convention: when the database is unconfigured (`DATABASE_URL` unset) or a query/write fails, they degrade silently (empty result / skipped write) and never block the Sumsub/Fireblocks webhook main flow or the transaction's own compliance submission outcome.

**travel_rule_company_clients / travel_rule_company_client_vaults / travel_rule_automation_events tables** (new in v2.4, backs F-16, standalone SQL file `docker/init_company_outbound.sql`, kept separate from the main `init.sql`)

| Table | Key fields | Description |
|------|------|------|
| `travel_rule_company_clients` | `external_user_id` (unique), `fireblocks_workspace_id`, `sumsub_applicant_id`, `company_info` JSONB, `notify_email`, `kyb_status` (`pending`/`approved`/`rejected`), `status` (`draft`/`applicant_created`/`active`/`disabled`), `env` | Our company client registry |
| `travel_rule_company_client_vaults` | `company_client_id` FK, `fireblocks_vault_account_id`, `address`, `asset_id` | Client ↔ Fireblocks Vault/address bindings, multiple per client |
| `travel_rule_automation_events` | `scenario` (fixed to `company_out_company` this round, reserved for future scenarios), `fb_txn_id`, `company_client_id` FK, `match_status`, `tr_txn_id`, `tr_outcome`, `email_sent`/`email_to` | Automation monitoring log, the sole data source for the new monitoring panel |

Same fail-open convention: reads on the main-flow side (`fireblocks-transaction-service.js` client matching) degrade silently to "no match" on failure, falling back to the existing Branch 1/2 flow; writes on the admin side (`company-client-routes.js`) return a normal 5xx on failure, surfaced by the frontend management panel.

#### v2.5 addendum: complete table inventory

As of baseline `f214a4b` the database has **28 tables / 32 migration files**
(`docker/migrations/001~032`; see `docs/DATABASE_MIGRATIONS.md` for the migration mechanism). Tables
already detailed above are not repeated here.

**A. Persistent shadow tables for in-memory state** (landed progressively since v2.4;
**these supersede Section 9's former "pure in-memory, must be persisted before go-live" text**)

| Table | Key fields | Notes |
|-------|-----------|-------|
| `travel_rule_inbound_freezes` | `fb_txn_id`, `kyt_txn_id`, `applicant_id`, `direction`, `workspace_id`, `frozen`, `frozen_at`, `unfrozen_at`, `tr_on_hold_at`, `tr_rejected_at` | Persistent shadow of `freeze-store.js`'s in-memory map — the **active freeze work queue**. Reloaded into memory by `rehydrateFreezeStore()` at startup in `src/index.js`, so freeze mappings survive restarts. Writes are best-effort and not awaited (see `COMPLIANCE_REVIEW.md` D-03) |
| `travel_rule_hash_sync_pending` | `fb_txn_id` (PK), `applicant_id`, `kyt_txn_id`, `txn_hash`, `env`, `status` | Pending queue for F-12 on-chain hash sync. **Shared by inbound and outbound as of v2.5** (keyed by `fb_txn_id`, direction-agnostic) |
| `travel_rule_counterparty_capture_pending` | `fb_txn_id`, `applicant_id`, `sender_wallet`, `counterparty_wallet`, `currency_code`, `crypto_chain`, `env`, `kyt_txn_id` | Pending queue for F-13 counterparty profile capture |

**B. Compliance trail and business history tables**

| Table | Key fields | Notes |
|-------|-----------|-------|
| `travel_rule_fireblocks_transactions` | `fb_txn_id`, `tr_txn_id`, `direction`, `action`, `tr_status`, `frozen`, `user_email`, `workspace_id` | Full historical snapshot per Fireblocks transaction — the **audit table shared by every automation branch** |
| `travel_rule_status_events` | `kyt_txn_id`, `txn_id`, `env`, `event_type` (`webhook`/`status_query`/`approve`/`reject`/`websdk_link`), `payload` | Per-transaction, retraceable **status change history**. Complements `tr-event-log.js` (last 50 webhooks in memory, not scoped per transaction, lost on restart) |
| `travel_rule_incoming_requests` | `kyt_txn_id`, `need_masking`, `destination_wallet`, `origin_wallet`, `ownership_status`, `tr_status`, `matched_fb_txn_id`, `counterparty_info` | F-19 counterparty precheck records |
| `travel_rule_direct_submissions` | request/response bodies, sender and beneficiary identity, `success` | Manual outbound direct-submit history, powering the frontend's "history" auto-fill dropdown |
| `travel_rule_inbound_check_submissions` | same (symmetric inbound implementation) | Manual inbound check Step B submission history |
| `fireblocks_webhook_events` | `event_key` (unique), `event_category`, `resource_id`, `status` | F-27 idempotent claim table |

**C. Credential and configuration tables**

| Table | Key fields | Notes |
|-------|-----------|-------|
| `sumsub_credentials` | `client_id`, `env`, `app_token`, **`secret_key_enc`**, **`webhook_secret_enc`**, `is_default`, `is_active` | F-21 multi-tenant credentials; key columns AES-256-GCM encrypted |
| `fireblocks_workspaces` | `id`, `label`, `api_key`, **`secret_key_pem_enc`**, `api_url` | F-22 multi-workspace credentials; private key AES-256-GCM encrypted |
| `fireblocks_workspace_sumsub_bindings` | Workspace ↔ Sumsub credential binding | Determines which Sumsub environment a Workspace's events belong to (**and therefore the webhook signature enforcement policy** — see `COMPLIANCE_REVIEW.md` C-02) |
| `app_mail_settings` | single row: `mode`, `real_transport` | F-24 mail mode runtime toggle |
| `app_level_settings` | single row: `kyc_level_individual`, `kyc_level_company`, `tr_level_names`, `completion_notify_email` | F-24 Level runtime configuration |

**D. Authentication and audit tables**

| Table | Key fields | Notes |
|-------|-----------|-------|
| `app_users` | `username`, **`password_hash`** (bcryptjs), `display_name`, `status`, `last_login_at` | F-23 admin accounts |
| `session` | `sid`, `sess`, `expire` | `connect-pg-simple` session table |
| `app_audit_log` | `user_id`, `username`, `method`, `path`, `status_code`, `duration_ms`, `request_body` (**redacted**), `ip` | F-23 operation audit |

**E. Fireblocks address intermediate tables**

| Table | Key fields | Notes |
|-------|-----------|-------|
| `fireblocks_vault_addresses` | `workspace_id`, `vault_account_id`, `asset_id`, `address`, `network`, `bound_user` | F-26 Vault address cache |
| `fireblocks_whitelisted_addresses` | `workspace_id`, `wallet_type`, `wallet_id`, `asset_id`, `address`, `network` | F-26 whitelist address cache |

> **Note**: the read path for `travel_rule_counterparty_profiles` (F-13) has been merged into
> `travel_rule_counterparty_directory` — outbound Branch 1 now queries `findVerifiedProfile()`, which
> **only trusts entries with `source='sumsub_verified'`**. Manually maintained directory entries do
> **not** participate in Branch 1's automated compliance decision; this risk boundary is explicitly
> documented in comments in `fireblocks-transaction-service.js`.

### 6.2 In-Memory Data Structures

**fbWebhookStore** (most recent 20 Fireblocks events, `src/services/fb-event-log.js`)

```json
{
  "_receivedAt": "ISO8601 timestamp",
  "txnInfo": {
    "txnId": "transaction ID",
    "fromWallet": "sender wallet address",
    "toWallet": "receiver wallet address",
    "amount": 1.5,
    "currencyCode": "ETH",
    "direction": "out | in",
    "userId": "Sumsub externalUserId",
    "userEmail": "user email address"
  },
  "action": "direct_submit | websdk_created | inbound_tr | skipped",
  "applicantId": "Sumsub applicantId",
  "trTxnId": "Sumsub Travel Rule transaction ID (inbound scenario)",
  "trStatus": "existing | created | sdk_created | error | skipped_no_wallets",
  "frozen": true,
  "frozenAt": "ISO8601 freeze timestamp",
  "unfrozenAt": "ISO8601 unfreeze timestamp (if unfrozen)",
  "trRejected": false,
  "trRejectedAt": "ISO8601 rejection timestamp (if rejected)",
  "sdkToken": "WebSDK Token (if the WebSDK path was used)",
  "emailSent": true,
  "emailTo": "recipient email",
  "env": "sandbox | production",
  "source": "real | mock"
}
```

**freezeStore** (freeze state map, `src/services/freeze-store.js`, in-process `Map`)

> **⚠️ v2.5 correction**: this was previously annotated "lost on restart", which is no longer
> accurate. The map now has a persistent shadow table, `travel_rule_inbound_freezes`, reloaded during
> startup by `rehydrateFreezeStore()` in `src/index.js`. The in-memory map remains the **authoritative
> source driving unfreezing within a request** (shadow-table writes are best-effort and not awaited),
> but the mapping itself now survives restarts.
>
> On reload, three keys are registered per record: `fb:{fbTxnId}` (**most reliable** — guarantees
> every record under the same applicantId stays enumerable via `findPendingByApplicantId()` without
> clobbering one another), `kytTxnId`, and `app:{applicantId}` (fallback).

```
key: sumsub_trTxnId  or  'app:' + sumsub_applicantId   (both keys may point to the same entry object)
value: {
  fbTxnId:      "Fireblocks transaction ID",
  direction:    "in",
  frozenAt:     "ISO8601",
  frozen:       true,
  unfrozenAt?:  "ISO8601",
  trRejectedAt?:"ISO8601"
}
```

**trHashSyncStore / counterpartyCaptureStore** (new in v2.3, back F-12 on-chain hash sync and F-13 counterparty profile capture respectively)

> **⚠️ v2.5 correction**: both were previously in-process `Map`s lost on restart; they are now
> **database-persisted** — via `tr-hash-sync-persistence-service.js` →
> `travel_rule_hash_sync_pending` and `counterparty-profile-capture-persistence-service.js` →
> `travel_rule_counterparty_capture_pending` respectively. The data structure below is retained as a
> field reference. Additionally, F-12's hash sync queue is **shared by inbound and outbound** as of
> v2.5 (the table is keyed by `fb_txn_id` and doesn't care about direction).

```
key: Fireblocks transaction ID (fbTxnId)
value (hash sync):        { fbTxnId, applicantId, env, kytTxnId: string|null, txnHash: string|null }
value (profile capture):  { fbTxnId, applicantId, senderWallet, counterpartyWallet,
                             currencyCode, cryptoChain, env, kytTxnId: string|null }
```
Both maps follow the same "fire a one-time action once two async conditions are both met, then clear the entry" pattern as freezeStore — only the correlated fields and triggered action differ. When the `applicantKytTxnCreated` webhook arrives, both need to look up the pending entry by `applicantId`; that lookup logic has been extracted into a shared helper (`pending-store-utils.js`) to avoid duplicating it.

**applicantReviewStore** (new in v2.3, backs F-11 KYC Applicant persistence; `src/services/applicant-review-store.js`, in-process `Map`, lost on restart)

```
key: sumsubApplicantId
value: { externalUserId, type, info, levelName, env, createdConfirmed: bool, approved: bool }
```

---

## 7. API Endpoint Reference

Every table below includes a **File** column pointing to the route file that implements the endpoint (all under `src/`) — see Integration Guide Section 3 for what each underlying `services/*` module does.

### 7.1 Fireblocks

| Method | Path | Description | File |
|--------|------|-------------|------|
| POST | `/api/fireblocks/webhook` | Receive real Fireblocks Webhook | `routes/fireblocks-routes.js` |
| ~~POST~~ | ~~`/api/fireblocks/test/outbound`~~ | **Removed 2026-08-19** (security cleanup, see F-09) | — |
| ~~POST~~ | ~~`/api/fireblocks/test/inbound`~~ | **Removed 2026-08-19** (security cleanup, see F-09) | — |
| POST | `/api/fireblocks/resend-email` | Resend TR/KYC confirmation email | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/freeze/register` | Manually restore a freeze record (used after a service restart) | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/webhook/recent` | Retrieve recent Webhook events | `routes/fireblocks-routes.js` |

### 7.2 Travel Rule / KYC (Sumsub)

| Method | Path | Description | File |
|--------|------|-------------|------|
| POST | `/api/tr/proxy` | Generic Sumsub API proxy (backend-signed) | `routes/tr-routes.js` |
| GET | `/api/tr/meta` | Retrieve environment and Level metadata | `routes/tr-routes.js` |
| POST | `/api/tr/init/out` | Manually trigger outbound TR SDK Token generation (supports passing `applicantId` to force reuse) | `routes/tr-routes.js` |
| POST | `/api/tr/init/in` | Manually trigger inbound TR SDK Token generation | `routes/tr-routes.js` |
| **POST** | **`/api/tr/kyc/access-token`** | **Check/create Applicant and generate a KYC/KYB WebSDK AccessToken (Level auto-selected by customer type)** | `routes/tr-routes.js` |
| GET | `/api/tr/txns` | Query KYT transaction list | `routes/tr-routes.js` |
| GET | `/api/tr/txns/:txnId` | Query single transaction details | `routes/tr-routes.js` |
| GET | `/api/tr/txns/:txnId/status` | Query TR status | `routes/tr-routes.js` |
| POST | `/api/tr/webhook` | Receive Sumsub Webhook (drives freeze/unfreeze, KYC persistence, hash sync, counterparty profile capture) | `routes/tr-routes.js` |
| GET | `/api/tr/webhook/recent` | Retrieve recent Sumsub events | `routes/tr-routes.js` |
| GET | `/api/tr/applicants` | **(New in v2.3)** Query approved Applicants (backs F-11 KYC persistence) | `routes/tr-routes.js` |
| POST | `/api/tr/vasps/refresh` | **(New in v2.3)** Refresh the local VASP directory cache (backs F-15) | `routes/tr-routes.js` |
| GET | `/api/tr/vasps` | **(New in v2.3)** Fuzzy name search against the cached VASP list | `routes/tr-routes.js` |
| GET | `/api/tr/txns/query-inbound` | **(New in v2.4)** Flexible inbound Travel Rule transaction lookup (backs the "inbound check" panel's manual review, any combination of paymentTxnId/wallet/currency/chain/amount range/date range filters) | `routes/tr-routes.js` |
| POST | `/api/tr/txns/inbound` | **(New in v2.4)** Manually creates an inbound Travel Rule transaction (the "After Deposit" direct API, `direction=in`, maps to `POST /resources/applicants/{applicantId}/kyt/txns/-/data`) | `routes/tr-routes.js` |

### 7.3 Wallet Address Whitelist (New in v2.3, standalone `/api/wallet` prefix, backs F-14)

| Method | Path | Description | File |
|--------|------|-------------|------|
| POST | `/api/wallet/import` | Bulk-import wallet addresses into the Sumsub whitelist (≤10,000 per batch) | `routes/wallet-routes.js` |
| POST | `/api/wallet/hash` | Compute a wallet address's SHA-256 hash locally (debug/verification only, no Sumsub API call) | `routes/wallet-routes.js` |
| POST | `/api/wallet/applicants/:applicantId/link` | Link a wallet address to a specific Applicant | `routes/wallet-routes.js` |

### 7.4 Sumsub KYC (Legacy Routes)

| Method | Path | Description | File |
|--------|------|-------------|------|
| POST | `/api/sumsub/access-token` | Generate KYC SDK AccessToken (single-environment, legacy) | `index.js` |
| GET | `/api/sumsub/applicant` | Query Applicant by userId | `index.js` |
| GET | `/api/sumsub/applicant/:id/status` | Query document verification status | `index.js` |
| GET | `/api/sumsub/applicant/:id/review` | Query latest review details | `index.js` |
| GET | `/api/ngrok-url` | Get current ngrok public URL | `index.js` |
| GET | `/health` | Service health check | `index.js` |

### 7.5 Company Client Management + Outbound Automation Monitoring (New in v2.4, standalone `/api/company-clients` prefix, backs F-16)

| Method | Path | Description | File |
|--------|------|-------------|------|
| POST | `/api/company-clients` | Creates a company client + calls Sumsub to create the company Applicant | `routes/company-client-routes.js` |
| GET | `/api/company-clients` | Client list | `routes/company-client-routes.js` |
| GET | `/api/company-clients/:id` | Client detail | `routes/company-client-routes.js` |
| PATCH | `/api/company-clients/:id` | Updates `notifyEmail`/`status`/`fireblocksWorkspaceId` | `routes/company-client-routes.js` |
| POST | `/api/company-clients/:id/vaults` | Binds a Vault/address + triggers the Sumsub payments link | `routes/company-client-routes.js` |
| GET | `/api/company-clients/:id/vaults` | Binding list | `routes/company-client-routes.js` |
| DELETE | `/api/company-clients/:id/vaults/:vaultId` | Removes a binding | `routes/company-client-routes.js` |
| GET | `/api/company-clients/automation-events` | Automation event monitoring list (updated once `POST /api/tr/webhook` reports an outcome) | `routes/company-client-routes.js` |

### 7.6 Counterparty Address Book (New in v2.4, standalone `/api/counterparties` prefix, backs F-18)

| Method | Path | Description | File |
|--------|------|-------------|------|
| POST | `/api/counterparties` | Creates a counterparty directory entry | `routes/counterparty-directory-routes.js` |
| GET | `/api/counterparties` | List (loaded by the various manual forms' dropdowns; supports `workspaceId`/`companyClientId`/`type`/`env`/`q` filters) | `routes/counterparty-directory-routes.js` |
| GET | `/api/counterparties/:id` | Detail | `routes/counterparty-directory-routes.js` |
| PATCH | `/api/counterparties/:id` | Edit | `routes/counterparty-directory-routes.js` |
| DELETE | `/api/counterparties/:id` | Delete | `routes/counterparty-directory-routes.js` |

### 7.7 Authentication & Audit (documented in v2.5, backs F-23)

| Method | Path | Description | File |
|--------|------|-------------|------|
| POST | `/auth/login` | Log in (bcryptjs verification, establishes a session) | `routes/auth-routes.js` |
| POST | `/auth/logout` | Log out | `routes/auth-routes.js` |
| GET | `/auth/me` | Query current login state (returns `data:null` when logged out rather than redirecting) | `routes/auth-routes.js` |
| GET | `/api/audit-log` | Query the operation audit log (supports `userId`/`path`/`limit` filters) | `routes/audit-log-routes.js` |

### 7.8 Runtime Configuration (documented in v2.5, backs F-24)

| Method | Path | Description | File |
|--------|------|-------------|------|
| GET | `/api/mail-settings` | Query the current mail mode and real delivery method | `routes/mail-settings-routes.js` |
| PUT | `/api/mail-settings` | Switch between `mailtrap` / `real` | `routes/mail-settings-routes.js` |
| PUT | `/api/mail-settings/real-transport` | Switch the real-mode delivery method (`smtp` / `graph`) | `routes/mail-settings-routes.js` |
| GET | `/api/level-settings` | Query KYC/KYB/TR Levels and the completion notification mailbox | `routes/level-settings-routes.js` |
| PUT | `/api/level-settings` | Update the above (effective immediately, no restart) | `routes/level-settings-routes.js` |

### 7.9 Sumsub Multi-Tenant Credentials (documented in v2.5, backs F-21)

| Method | Path | Description | File |
|--------|------|-------------|------|
| GET | `/api/tr/credentials` | Credential list (`appToken`/`secretKey` returned masked) | `routes/tr-routes.js` |
| POST | `/api/tr/credentials` | Create a credential (key columns encrypted at rest) | `routes/tr-routes.js` |
| PATCH | `/api/tr/credentials/:id` | Update (leaving `secretKey`/`webhookSecret` empty means "unchanged") | `routes/tr-routes.js` |
| DELETE | `/api/tr/credentials/:id` | Delete | `routes/tr-routes.js` |
| POST | `/api/tr/credentials/test-connectivity` | Connectivity test | `routes/tr-routes.js` |

### 7.10 Fireblocks Workspaces / Address Tables / Precheck (documented in v2.5, backs F-19, F-22, F-26)

| Method | Path | Description | File |
|--------|------|-------------|------|
| GET | `/api/fireblocks/workspaces` | Workspace list | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/workspaces` | Create a Workspace (private key encrypted at rest) | `routes/fireblocks-routes.js` |
| PATCH | `/api/fireblocks/workspaces/:id` | Update | `routes/fireblocks-routes.js` |
| DELETE | `/api/fireblocks/workspaces/:id` | Delete | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/workspaces/:id/test-connectivity` | Connectivity test | `routes/fireblocks-routes.js` |
| PUT | `/api/fireblocks/workspaces/:workspaceId/sumsub-binding` | Bind the Sumsub credential this Workspace uses | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/workspaces/alerts` | Workspace alert list | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/vault-addresses/sync` | Sync the Vault address table | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/vault-addresses` | Query the Vault address table | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/vault-addresses/:id/unbind` | Unbind an address from a client | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/whitelist-addresses/sync` | Sync the whitelist address table | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/whitelist-addresses` | Query the whitelist address table | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/vault-asset-events` | Vault `asset.added` event list | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/whitelist-wallet-events` | Whitelisted-wallet `asset.added` event list | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/incoming-requests` | F-19 counterparty precheck record list | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/incoming-requests/:kytTxnId/ownership` | Confirm / deny wallet ownership | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/transaction/:txId` | Query a single Fireblocks transaction | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/freeze` | Manual freeze | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/unfreeze` | Manual unfreeze | `routes/fireblocks-routes.js` |
| GET | `/api/fireblocks/transactions` | Persisted transaction record list | `routes/fireblocks-routes.js` |

### 7.11 v2.5 addendum: new `/api/tr` and `/api/company-clients` endpoints

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/tr/direct-submit` | Manual outbound direct submission (`/resources/applicants/-/kyt/txns/-/data`; no pre-created Applicant needed, `levelName` must be passed explicitly) |
| GET | `/api/tr/direct-submit/history` | Manual outbound submission history (powers form auto-fill) |
| GET | `/api/tr/txns/inbound/history` | Manual inbound check submission history |
| POST | `/api/tr/txns/:txnId/approve` | Manual approval (GREEN) |
| POST | `/api/tr/txns/:txnId/reject` | Manual rejection (RED) |
| POST | `/api/tr/txns/:txnId/websdk-link` | Generate a WebSDK verification link (F-17 on-hold remediation — lets compliance staff manually regenerate/resend) |
| GET | `/api/tr/txns/:txnId/status-history` | Full status change history for the transaction (`travel_rule_status_events`) |
| POST | `/api/tr/txns/:txnId/cancel` | Cancel the transaction |
| PATCH | `/api/tr/txns/:txnId/hash` | Manually backfill the on-chain hash (success triggers the F-25 completion email) |
| POST | `/api/company-clients/import` | **Import an existing KYB-approved Sumsub Applicant** as a company client (skips the "call Sumsub to create an applicant" step) |
| GET | `/api/company-clients/lookup/:applicantId` | Pre-import preview/confirmation (read-only, writes nothing) |
| POST | `/api/company-clients/ingest` | Bulk import |
| POST | `/api/company-clients/websdk-link` | Generate a KYB WebSDK link |
| POST | `/api/company-clients/:id/refresh-kyb` | Actively refresh that client's KYB review status |
| POST | `/api/company-clients/:id/vaults/bind-from-cache` | Bulk-bind Vaults/addresses from the address intermediate table (F-26) |

---

## 8. Environment Configuration Requirements

### 8.1 Required (Sandbox)

| Variable | Description |
|----------|-------------|
| `SUMSUB_APP_TOKEN` | Sumsub Sandbox App Token |
| `SUMSUB_SECRET_KEY` | Sumsub Sandbox Secret Key |
| `WEBHOOK_SECRET` | Sumsub Webhook HMAC verification secret |
| `APP_BASE_URL` | Application public URL (ngrok URL or production domain) |

### 8.2 Applicant KYC/KYB Level Configuration (New)

> **⚠️ Changed in v2.5**: these are now **runtime database configuration** (the `app_level_settings`
> table, read/written from the Travel Rule page's "TR Environment Config → Level Config", effective
> immediately with no restart). The variables below serve **only as fallback defaults when the
> database is unavailable**; business logic no longer reads them directly. See F-24.

| Variable | Default | Description |
|----------|---------|-------------|
| `KYC_LEVEL_INDIVIDUAL` | `Level 1: OTC_MS 10.07.26` | KYC Level used when creating an individual customer's Applicant (fallback) |
| `KYC_LEVEL_COMPANY` | `basic-kyb-level OTC` | KYB Level used when creating a company customer's Applicant (fallback) |
| `TR_LEVEL_NAME(S)` | — | Travel Rule WebSDK Level candidate list (fallback) |

### 8.3 Email Notification

> **⚠️ Changed in v2.5**: the mail mode (`mailtrap` / `real`) and the real-mode delivery method
> (`smtp` / `graph`) are now a **runtime database toggle** (the `app_mail_settings` table, switched
> via "📧 Mail Mode" at the top of the Travel Rule page). The variables below only supply
> **credentials**; they no longer decide which set is active. See F-24.

**Test mode (Mailtrap sandbox — every email is intercepted into a virtual inbox, never really delivered)**

| Variable | Description |
|----------|-------------|
| `MAILTRAP_HOST` / `MAILTRAP_PORT` / `MAILTRAP_USER` / `MAILTRAP_PASS` | Mailtrap sandbox SMTP credentials |
| `EMAIL_FROM_NAME` / `EMAIL_FROM_ADDRESS` | Sender display name / address |
| `DEFAULT_NOTIFY_EMAIL` | Default notification recipient |

**Real mode · SMTP delivery**

| Variable | Description |
|----------|-------------|
| `REAL_SMTP_HOST` / `REAL_SMTP_PORT` / `REAL_SMTP_USER` / `REAL_SMTP_PASS` / `REAL_SMTP_SECURE` | Real SMTP credentials (actually delivers to the recipient's mailbox) |
| `REAL_EMAIL_FROM_NAME` / `REAL_EMAIL_FROM_ADDRESS` | Real-mode sender |
| `REAL_MAIL_TRANSPORT` | Fallback delivery method when the database is unavailable (`smtp` / `graph`) |

**Real mode · Microsoft Graph delivery** (for when a company M365 tenant disables SMTP AUTH)

| Variable | Description |
|----------|-------------|
| `GRAPH_TENANT_ID` / `GRAPH_CLIENT_ID` / `GRAPH_CLIENT_SECRET` | Azure AD App Registration (requires the Graph `Mail.Send` application permission + admin consent) |
| `GRAPH_SENDER_MAILBOX` | Sending mailbox (Graph's sender identity is fixed to this mailbox, unlike SMTP's freely-settable `from`); defaults to reusing `REAL_EMAIL_FROM_ADDRESS` |

### 8.4 Fireblocks

| Variable | Description |
|----------|-------------|
| `FIREBLOCKS_API_KEY` | Fireblocks REST API Key (used for both wallet address lookup and freeze/unfreeze calls) |
| `FIREBLOCKS_NETWORK_TYPE` | Whether the default / single-workspace credentials are `mainnet` or `testnet` (default `testnet`); decides which asset lookup set they read/write. Dynamically added Workspaces each pick theirs in Workspace management, see F-28 |
| `auth/fireblocks_secret.key` | Fireblocks RSA private key file (PEM format) — **legacy path**; as of v2.5, multi-workspace credentials are stored encrypted in the database instead, see F-22 |

### 8.5 Database Configuration

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | PostgreSQL connection string. **Upgraded from "recommended" to de facto required as of v2.5**: login/audit (F-23), multi-tenant credentials (F-21), Workspace credentials (F-22), runtime configuration (F-24), and freeze-state persistence all depend on the database. Most side-path services still degrade fail-open, but **credential services do the opposite — write methods throw outright** (silently skipping would risk using the wrong credential, which is more dangerous than failing) |

### 8.5b Authentication & Credential Encryption (New in v2.5, backs F-21–F-23)

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTH_ENABLED` | `false` | **⚠️ Off by default; production MUST set it to `true`**, otherwise the entire site is open (including credential management and unfreeze endpoints). See the Section 9 checklist |
| `SESSION_SECRET` | — | express-session signing secret; must be configured and kept secret |
| `SESSION_IDLE_TIMEOUT_MINS` | `5` | Idle auto-logout in minutes (`rolling: true`, refreshed on every request) |
| `BEHIND_REVERSE_PROXY` | `false` | Whether the app sits behind a reverse proxy; also drives `trust proxy` and the session cookie's `secure` attribute |
| `CREDENTIAL_ENCRYPTION_KEY` | — | **32-byte hex (64 chars)**, used for AES-256-GCM encryption of the key columns in `sumsub_credentials` and `fireblocks_workspaces`. **Losing it makes every stored credential undecryptable — back it up carefully.** Encrypt/decrypt throw when unset (no plaintext fallback), which is intended |

### 8.6 Production-Only

| Variable | Description |
|----------|-------------|
| `SUMSUB_APP_TOKEN_PRODUCTION` | Sumsub Production App Token |
| `SUMSUB_SECRET_KEY_PRODUCTION` | Sumsub Production Secret Key |
| `FIREBLOCKS_PUBLIC_KEY` | Fireblocks Production Webhook public key (overrides the sandbox key built into `config.js`) |

---

## 9. Key Integration Checkpoints for Production

| Checkpoint | Description |
|------------|-------------|
| Replace Webhook Public Key | Production Fireblocks uses a different public key. It **must** be configured via the `FIREBLOCKS_PUBLIC_KEY` environment variable to override the sandbox default in `config.js` |
| Replace SMTP Service | Replace Mailtrap with a production SMTP provider (e.g. SendGrid, AWS SES) |
| Remove ngrok | Use a real domain in production; remove the ngrok container from docker-compose |
| Database persistence | All core business tables are built and wired in (28 total, see Section 6.1). Only webhook event history (`fb-event-log.js`/`tr-event-log.js`) remains an in-memory cache — but per-transaction retraceable status history is already covered by the `travel_rule_status_events` table, so the in-memory cache now only serves the frontend's live panel |
| ~~**Freeze-state persistence**~~ | ✅ **Completed in v2.5; this item is obsolete.** Freeze state is persisted to `travel_rule_inbound_freezes` and reloaded into `freeze-store.js`'s in-memory map by `rehydrateFreezeStore()` during startup in `src/index.js`, so the mapping survives restarts. **Residual concern**: shadow-table writes are best-effort and not awaited, so "DB write failure + process restart" together can still lose the record (funds stay frozen on the Fireblocks side, but this system loses track of them) — `POST /api/fireblocks/freeze/register` is the manual-recovery mitigation. See `COMPLIANCE_REVIEW.md` D-03 |
| ~~**Persist the on-chain hash sync / counterparty capture in-memory maps**~~ | ✅ **Completed in v2.5; this item is obsolete.** Persisted to `travel_rule_hash_sync_pending` and `travel_rule_counterparty_capture_pending` respectively (F-12's hash sync queue is shared by inbound and outbound as of v2.5) |
| **🔴 Sumsub webhook secret is mandatory** | `WEBHOOK_SECRET` / `WEBHOOK_SECRET_PRODUCTION` **must** be configured in production. A fail-open gap in signature verification was fixed on 2026-08-19 (a missing `x-payload-digest` header skipped verification entirely — see `COMPLIANCE_REVIEW.md` C-01). After the fix, if neither secret is configured the system still passes requests through with a prominent warning (preserving local-dev convenience), so this must be verified before go-live |
| ~~**🟠 Disable test endpoints in production**~~ | ✅ **Addressed 2026-08-19; this item is obsolete**: both endpoints and the `npm run test:mock` CLI were removed outright, so no environment switch is needed. No live callers existed at removal time (the frontend buttons' `sendMockTxn` handler was never defined anywhere in the repository). Alternatives are listed under F-09 (`COMPLIANCE_REVIEW.md` C-03) |
| **🟠 `AUTH_ENABLED` must be explicitly enabled** | Defaults to `false` (`config.js:206` tests `=== 'true'`); omitting it leaves the entire site open, including credential management and unfreeze endpoints. Verify `AUTH_ENABLED=true` is set in `.env` before go-live (`COMPLIANCE_REVIEW.md` C-04) |
| **🟠 Credential encryption key** | `CREDENTIAL_ENCRYPTION_KEY` (32-byte hex) must be configured and **backed up carefully** — it encrypts the key columns of both `sumsub_credentials` and `fireblocks_workspaces`; losing it makes every stored credential undecryptable. Encrypt/decrypt throw when it is unset (no plaintext fallback), which is intended behavior |
| **🟠 nodemailer high-severity advisory** | The current 6.10.1 has a HIGH-severity advisory (email may be delivered to an unintended domain). This system emails TR confirmation links containing customer information, so evaluate upgrading to 9.x before go-live (a major-version bump; requires regression across the Mailtrap / Mailgun SMTP / Graph delivery paths) |
| ~~**Confirm the on-chain hash sync endpoint works on the production account**~~ | ✅ **Obsolete as of v2.5**: that 404 was a misdiagnosis caused by a wrong path and field name; corrected 2026-08-08 to `PATCH .../data/info` + `{ paymentTxnId }`. No Sumsub-side enablement required. See F-12 |
| **Confirm wallet-whitelist prerequisites** | F-14's wallet address import/linking requires the account already be registered as a VASP with Sumsub, and Automated validation enabled under Dashboard → Travel Rule Settings — both are Sumsub-side dashboard configuration; confirm before going live |
| Redis integration | Redis is included in docker-compose but unused; wire it in if session management or distributed caching is needed |
| Travel Rule Level confirmation | Confirm the TR Level Name with Sumsub for the production environment; configure via `TR_LEVEL_NAME` |
| **KYC/KYB Level confirmation** | Confirm with Sumsub the actual production individual/company Level names, configured via `KYC_LEVEL_INDIVIDUAL` / `KYC_LEVEL_COMPANY` (Sandbox and Production Level names may differ) |
| SDK Token TTL | Default is 3600 seconds (1 hour); adjust via `TR_SDK_TTL_SECS` based on business requirements |
| Confirm Sandbox mock-document feature is not relied on | Sumsub Sandbox's WebSDK document-capture step offers a "generate test document" shortcut that overwrites review results with a fixed mock identity (e.g. `John Sandbox Mock-Doe`); this only affects Sandbox and does not exist in Production, but testers must be careful to distinguish it during Sandbox testing |

---

## 10. Risks & Constraints

| Risk | Impact | Mitigation |
|------|--------|-----------|
| **Sumsub webhook signature fail-open** (🔴 fixed) | A request that simply **omitted** the `x-payload-digest` header skipped verification entirely; the endpoint is login-exempt, so `applicantKytTxnApproved` could be forged to trigger the **automatic unfreezing** of frozen inbound funds | ✅ Fixed 2026-08-19: with a secret configured, a missing signature header is now a 403; the HMAC comparison uses `crypto.timingSafeEqual()`. When neither secret is configured, requests still pass but with a prominent warning. See `COMPLIANCE_REVIEW.md` C-01 |
| Webhook signature bypass (general) | Forged transaction events trigger compliance flow | Fireblocks side, RSA-SHA512: enforced in production, lenient in sandbox. Sumsub side, HMAC-SHA256: enforced (above). **⚠️ Note**: the "disable test endpoints in production" mitigation is **not yet implemented**, see C-03 |
| **Fireblocks signature enforcement depends on business config** (🟠 fixed) | Enforcement hinged on the `envName` resolved from the `workspaceId → credential binding`; any resolution failure fell back to `defaultEnv=sandbox` and the lenient branch. Since **`workspaceId` is a caller-supplied payload field**, omitting it bypassed signature verification entirely, allowing a forged `transaction.created` to trigger real TR submission, freezes and emails. The same fallback also silently downgraded a real workspace bound to a deactivated production credential | ✅ Fixed 2026-08-19: the test is inverted to "**lenient only when an active sandbox credential positively resolves**"; everything else (no workspaceId / unbound / deactivated credential / database unavailable) requires a valid signature. Added signature-check observability logging. Confirmed zero impact on the active integration workspace. See `COMPLIANCE_REVIEW.md` C-02 |
| **`AUTH_ENABLED` defaults to off** (🟠, risk accepted + detection added) | Omitting it leaves the whole site open, including credential management, Workspace private keys, manual unfreeze, and the audit log itself. **The degradation path is two stacked fail-opens**: `render-env-from-secrets.sh:98` renders `false` when the key is absent from Secrets, and `config.js:206` then treats anything not exactly `'true'` as `false` — neither errors out | ⚠️ 2026-08-19 decision: **do not invert the default** (inverting would break startup for any environment that doesn't declare the variable, and `app_users` has no default account, risking a silent lockout where the login wall is active but no account can log in). Added **detection** instead: a prominent startup warning when the login wall is off, and `authEnabled` exposed on `/health` for monitoring. **Residual risk**: a misconfiguration still leaves the site open — it is simply no longer silent. See the C-04 disposition record in `COMPLIANCE_REVIEW.md` |
| **Audit log redaction gap** (🟠 fixed) | `SENSITIVE_KEYS` lacked `apptoken`, so the Sumsub App Token landed in `app_audit_log.request_body` in plaintext (while the same field was masked in API responses) | ✅ Fixed 2026-08-19: added `apptoken`/`apitoken`/`sessionsecret`/`credentialencryptionkey`. **Residual**: a denylist is easy to miss again — recommend an allowlist for credential endpoints. See D-01 |
| **nodemailer high-severity advisory** (🟠) | The current 6.10.1 carries a HIGH advisory, "email may be delivered to an unintended domain"; this system emails TR confirmation links containing customer PII | Upgrade to 9.x (major version bump); requires regression across the Mailtrap / Mailgun SMTP / Graph delivery paths. See D-02 |
| SDK Token leakage | Anyone with the token can access the user's TR/KYC confirmation page | Token has a TTL and auto-expires; link is delivered via single-recipient email |
| **Freeze shadow-table write failure + restart** (🟡) | Shadow-table writes are best-effort and not awaited; combined, the two can make a freeze record vanish from the system's view — funds remain frozen on the Fireblocks side but this system no longer tracks them, so a later approval webhook finds no record and the transaction stays frozen indefinitely | `POST /api/fireblocks/freeze/register` provides a manual-recovery stopgap; recommend adding an explicit alerting channel for write failures plus an "in-memory map vs shadow table" consistency metric. See D-03 |
| No brute-force protection on login (🟡) | `/auth/login` has no rate limiting, failure counting, or account lockout | Passwords are correctly stored as bcryptjs hashes, limiting exposure to online brute force; recommend `express-rate-limit` + lockout after consecutive failures. See C-05 |
| In-memory event cache loss | Service restart causes Webhook history to be lost | Integrate PostgreSQL for persistence in production |
| Email not configured | TR email cannot be sent for outbound/inbound transactions | System logs a warning and continues; set up monitoring alerts |
| Fireblocks API rate limits | Wallet address lookup and freeze/unfreeze call frequency may be throttled | Cache address lookup results locally (current implementation re-queries each time; optimization possible) |
| **Sumsub query-parameter signature mismatch** | Strings containing parentheses `()` (e.g. Level names) can be encoded differently than the server's normalization, causing `401 app-token-signature-mismatch` | `strictEncode()` in `services/sumsub-client.js` percent-encodes `( ) ! * '` explicitly, matching Sumsub's server-side normalization |
| **Sandbox mock document overwrites real info** | A tester who clicks the "generate test document" shortcut during the WebSDK document-capture step ends up with a review result name that doesn't match the `info` submitted at Applicant creation | Upload a real/custom document image manually instead; or submit the document image directly via API to avoid triggering the Sandbox shortcut |
| **Branch 1 fully-automated submission uses a stale/incorrect counterparty profile** | If the counterparty's real-world identity or wallet changes (e.g. reassigned to a different entity) but the cached `travel_rule_counterparty_profiles` row isn't updated, Branch 1 will submit counterparty information that no longer matches reality | Profiles are keyed uniquely on "sender Applicant + counterparty wallet address," so a wallet change is treated as a brand-new pairing and won't hit the stale row; if the counterparty's identity changes without the wallet changing, that row needs manual update/removal |
| ~~**On-chain hash sync endpoint returns 404**~~ (resolved) | Long recorded as "needs Sumsub account-side enablement"; actually a permanent 404 caused by both a wrong path and a wrong field name (`.../data` + `{txnHash}`) | ✅ Corrected 2026-08-08 to `PATCH .../data/info` + `{ paymentTxnId }` (commit `26359ec`), matching the manual backfill endpoint `PATCH /api/tr/txns/:txnId/hash` that had always worked |
| **A failed hash sync silently swallows the completion email** (🟡) | `notifyIfOutboundCompleted()` sits in the same try-block as, and after, `updateTravelRuleHash()` — so when the sync fails the F-25 completion email is skipped too. Compliance operations get no signal; only a `failed` row appears in `travel_rule_hash_sync_pending` | The failed row retains `last_error` for troubleshooting; recommend moving the notification out of that try-block, or adding an alert/retry channel for `status='failed'` rows |
| **Counterparty profile capture depends on webhook arrival order** | Capture requires the `applicantKytTxnCreated` and `applicantKytTxnApproved` webhooks to arrive in order; if Sumsub never sends the former, or the order is unusual, this transaction's counterparty profile simply won't be captured (the current transaction's own TR submission is unaffected — only whether the *next* transfer can hit Branch 1) | Shares the same webhook-reception infrastructure (signature verification/retry semantics) as freeze/unfreeze coordination; a missed capture just falls back to Branch 2 next time, without interrupting the flow |

---

*End of document — update the version number and changelog when this document is revised*
