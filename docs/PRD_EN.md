# Product Requirements Document (PRD)

**Project**: Fireblocks × Sumsub Travel Rule Compliance Integration Platform
**Document Version**: v2.3
**Date**: 2026-07-13
**Status**: Draft
**Owner**: Richie Ruan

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
Step 1: Dedup check — if paymentTxnId is known, query Sumsub by it alone
        (the reliable unique key); otherwise require both the sender and
        beneficiary wallet plus the amount (±1 tolerance) to check for an
        existing inbound TR record
       ↓ not found
Step 2a: Attempt direct API creation (POST /resources/kyt/txns,
         type=travelRule, direction=in)
       ↓ 404 (rule pack not enabled in Dashboard)
Step 2b: Fall back to WebSDK — check/create Applicant + generate
         inbound WebSDK Token
       ↓
Step 3: Freeze the Fireblocks transaction
        (POST /v1/transactions/{txId}/freeze)
       ↓
Step 4: Send notification email (with confirmation link if WebSDK)
       ↓
Sumsub completes the compliance review and pushes a webhook:
  applicantKytTxnApproved → automatically unfreeze the transaction
  applicantKytTxnRejected → keep frozen, flag for manual handling
```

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

- Developers can simulate Webhook events via `/api/fireblocks/test/outbound` and `/api/fireblocks/test/inbound` without relying on real Fireblocks transactions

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
| Simulate Outbound | `POST /api/fireblocks/test/outbound` | Construct an outbound Webhook to trigger the full flow |
| Simulate Inbound | `POST /api/fireblocks/test/inbound` | Construct an inbound Webhook to trigger the After Deposit flow |
| Freeze record recovery | `POST /api/fireblocks/freeze/register` | Manually re-register a freeze entry after a service restart wipes in-memory state, so unfreeze can still be driven by later Sumsub webhooks |
| CLI Test Script | `npm run test:mock` | One-command CLI test; supports Branch 1 / Branch 2 |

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
- Once Fireblocks pushes a `TRANSACTION_STATUS_UPDATED` (`status=COMPLETED`) event, the on-chain hash is extracted and `PATCH /resources/kyt/txns/{kytTxnId}/data` is called to sync it back
- The sync only fires once both async conditions are met (Sumsub record ID known + on-chain hash known); this is a plain in-memory map, so a service restart requires manually patching the record via `POST /api/tr/proxy`
- **Known limitation**: this PATCH endpoint currently returns 404 for existing records on the sandbox account — suspected to require a Sumsub-side feature toggle for the account, to be confirmed with the Sumsub customer success team before going live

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
- **Automated matching and submission**: on an outbound webhook, matches a registered client by `(workspaceId, vaultAccountId)` first, falling back to `(workspaceId, address)`. On a match with KYB already approved:
  - An existing counterparty profile (F-13) → submits directly via the Sumsub existing-applicant API, fully automated, skipping the SDK
  - No counterparty profile → falls back to F-03 Branch 2's WebSDK flow, with the link emailed to the client's `notify_email`
  - KYB not yet approved → submission is deferred and logged as `matched_kyb_pending`, no freeze, no error, retried on the next transaction
- **Outcome notification**: once Sumsub returns `applicantKytTxnApproved`/`applicantKytTxnRejected`, an outcome notification email is sent to that client's `notify_email` (configured per client, not the global `DEFAULT_NOTIFY_EMAIL`)
- **Monitoring panel**: a new "🏢 Company Outbound Automation" tab in `travel-rule.html`, with three sub-panels — client management, Vault/payment binding, and automation event monitoring (`travel_rule_automation_events` table; the `scenario` column is reserved for the three remaining scenarios)

#### F-17: Outbound Unhosted Wallet Ownership Verification (New in v2.4)

After an outbound Travel Rule submission, Sumsub automatically runs VASP Attribution; when no counterparty VASP is identified, the wallet is judged unhosted and the transaction moves to `applicantKytOnHold` — an external WebSDK verification link must be generated and sent to the sender to prove ownership of the receiving wallet ([official flow](https://docs.sumsub.com/docs/unhosted-wallet-verification)). The full flow has been verified against a real sandbox account (Section 3.22 of `docs/INTEGRATION_GUIDE.md` records the complete request/response examples).

- **Detection**: on `applicantKytOnHold`, fetches `GET /resources/kyt/txns/{id}/one` and judges this scenario applies when `direction=out` and `typedTags` contains "Unhosted Wallet" (or `counterparty.paymentMethod.type === 'unhostedWallet'`) — all other on-hold reasons (e.g. F-04's inbound precheck cross-validation) are handled by the existing handlers running in parallel, without interference
- **Generating the verification link**: takes `scoringResult.applicantActions[].applicantActionId` → `GET /resources/applicantActions/{actionId}/one` to get `review.levelName` → `POST /resources/sdkIntegrations/levels/{levelName}/websdkLink` to generate the external link; skipped (no duplicate send) when the action's `review.reviewStatus` is already `completed` (the same wallet was verified before and Sumsub cached the result)
- **Recipient resolution**: reuses existing persistence lookups rather than a new table — checks F-16's `travel_rule_automation_events` first (company-outbound automation scenario) for `notify_email`, falling back to `travel_rule_fireblocks_transactions` (F-02's generic Branch 1/2 scenario, looked up by `tr_txn_id` for `user_email`)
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
| Email | Nodemailer + Mailtrap (dev) / SMTP (production) |
| Database | PostgreSQL 15 (three tables now wired up: KYC Applicants / outbound counterparty profiles / VASP cache — all optional, degrade gracefully when unconfigured; webhook event history is still in-memory only, not yet persisted) |
| Cache | Redis 7 (reserved) |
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
| applicant_type | VARCHAR(20) | `individual` \| `company` |
| level_name | VARCHAR(255) | KYC/KYB Level used at creation |
| env | VARCHAR(20) | `sandbox` \| `production` |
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
| counterparty_type | VARCHAR(20) | `individual` \| `company` |
| counterparty_info | JSONB | Counterparty firstName/lastName or companyName |
| counterparty_vasp_internal_id | VARCHAR(64) | Counterparty VASP internalId (captured from the completed KYT record) |
| currency_code / crypto_chain | VARCHAR(20) | Currency/chain |
| env | VARCHAR(20) | `sandbox` \| `production` |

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
| `travel_rule_company_clients` | `external_user_id` (unique), `fireblocks_workspace_id`, `sumsub_applicant_id`, `company_info` JSONB, `notify_email`, `kyb_status` (`pending`\|`approved`\|`rejected`), `status` (`draft`\|`applicant_created`\|`active`\|`disabled`), `env` | Our company client registry |
| `travel_rule_company_client_vaults` | `company_client_id` FK, `fireblocks_vault_account_id`, `address`, `asset_id` | Client ↔ Fireblocks Vault/address bindings, multiple per client |
| `travel_rule_automation_events` | `scenario` (fixed to `company_out_company` this round, reserved for future scenarios), `fb_txn_id`, `company_client_id` FK, `match_status`, `tr_txn_id`, `tr_outcome`, `email_sent`/`email_to` | Automation monitoring log, the sole data source for the new monitoring panel |

Same fail-open convention: reads on the main-flow side (`fireblocks-transaction-service.js` client matching) degrade silently to "no match" on failure, falling back to the existing Branch 1/2 flow; writes on the admin side (`company-client-routes.js`) return a normal 5xx on failure, surfaced by the frontend management panel.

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

**freezeStore** (freeze state map, `src/services/freeze-store.js`, in-process `Map`, lost on restart)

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

**trHashSyncStore / counterpartyCaptureStore** (new in v2.3, back F-12 on-chain hash sync and F-13 counterparty profile capture respectively; `src/services/tr-hash-sync-store.js` / `counterparty-profile-capture-store.js`, both in-process `Map`s lost on restart)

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
| POST | `/api/fireblocks/test/outbound` | Simulate outbound transaction test | `routes/fireblocks-routes.js` |
| POST | `/api/fireblocks/test/inbound` | Simulate inbound transaction test (triggers the After Deposit flow) | `routes/fireblocks-routes.js` |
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
| POST | `/api/tr/txns/inbound` | **(New in v2.4)** Manually creates an inbound Travel Rule transaction (the "After Deposit" direct API, `direction=in`, maps to `POST /resources/kyt/txns`) | `routes/tr-routes.js` |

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

| Variable | Default | Description |
|----------|---------|-------------|
| `KYC_LEVEL_INDIVIDUAL` | `Level 1: OTC_MS 10.07.26` | KYC Level used when creating an individual customer's Applicant |
| `KYC_LEVEL_COMPANY` | `basic-kyb-level OTC` | KYB Level used when creating a company customer's Applicant |

### 8.3 Email Notification

| Variable | Description |
|----------|-------------|
| `MAILTRAP_HOST` | SMTP server address |
| `MAILTRAP_PORT` | SMTP port |
| `MAILTRAP_USER` | SMTP username |
| `MAILTRAP_PASS` | SMTP password |
| `DEFAULT_NOTIFY_EMAIL` | Default notification recipient |

### 8.4 Fireblocks

| Variable | Description |
|----------|-------------|
| `FIREBLOCKS_API_KEY` | Fireblocks REST API Key (used for both wallet address lookup and freeze/unfreeze calls) |
| `auth/fireblocks_secret.key` | Fireblocks RSA private key file (PEM format) |

### 8.5 Database Configuration (No Longer Purely Reserved as of v2.3 — Recommended)

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | PostgreSQL connection string; when unset, KYC persistence (F-11), automatic counterparty profile capture (F-13, which in turn determines whether F-03 Branch 1 can ever fire), and the VASP directory cache (F-15) all degrade automatically to unavailable — no other core compliance flow is affected |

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
| Database persistence | The KYC Applicant (F-11), counterparty profile (F-13), and VASP cache (F-15) tables are built and wired into the business flow; webhook event history (`fb-event-log.js`/`tr-event-log.js`) is still an in-memory cache and needs separate persistence if required |
| **Freeze-state persistence** | `services/freeze-store.js` is currently a pure in-memory `Map` and is wiped on every service restart; before going to production this **must** be migrated to durable storage (SQLite/PostgreSQL/Redis), otherwise already-frozen transactions cannot be auto-unfrozen by a later Sumsub webhook after a restart and require manual intervention |
| **Persist the on-chain hash sync / counterparty capture in-memory maps** | `tr-hash-sync-store.js` and `counterparty-profile-capture-store.js` (F-12/F-13) are likewise pure in-memory `Map`s and lose any pending entries on restart; as with freeze state, evaluate whether production needs durable storage for these |
| **Confirm the on-chain hash sync endpoint works on the production account** | `PATCH /resources/kyt/txns/{kytTxnId}/data` (F-12) still returns 404 for existing records on the current sandbox account, suspected to need a Sumsub-side feature toggle for the account — confirm with the Sumsub customer success team before going live |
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
| Webhook signature bypass | Forged transaction events trigger compliance flow | RSA-SHA512 / HMAC-SHA256 enforced verification; disable test endpoints in production |
| SDK Token leakage | Anyone with the token can access the user's TR/KYC confirmation page | Token has a TTL and auto-expires; link is delivered via single-recipient email |
| **In-memory freeze state loss** | Service restart wipes `freezeStore`, so an already-frozen transaction can no longer be auto-unfrozen by a later Sumsub webhook | `POST /api/fireblocks/freeze/register` provides a manual-recovery stopgap; durable persistence is mandatory before production (see Section 9) |
| In-memory event cache loss | Service restart causes Webhook history to be lost | Integrate PostgreSQL for persistence in production |
| Email not configured | TR email cannot be sent for outbound/inbound transactions | System logs a warning and continues; set up monitoring alerts |
| Fireblocks API rate limits | Wallet address lookup and freeze/unfreeze call frequency may be throttled | Cache address lookup results locally (current implementation re-queries each time; optimization possible) |
| **Sumsub query-parameter signature mismatch** | Strings containing parentheses `()` (e.g. Level names) can be encoded differently than the server's normalization, causing `401 app-token-signature-mismatch` | `strictEncode()` in `services/sumsub-client.js` percent-encodes `( ) ! * '` explicitly, matching Sumsub's server-side normalization |
| **Sandbox mock document overwrites real info** | A tester who clicks the "generate test document" shortcut during the WebSDK document-capture step ends up with a review result name that doesn't match the `info` submitted at Applicant creation | Upload a real/custom document image manually instead; or submit the document image directly via API to avoid triggering the Sandbox shortcut |
| **Branch 1 fully-automated submission uses a stale/incorrect counterparty profile** | If the counterparty's real-world identity or wallet changes (e.g. reassigned to a different entity) but the cached `travel_rule_counterparty_profiles` row isn't updated, Branch 1 will submit counterparty information that no longer matches reality | Profiles are keyed uniquely on "sender Applicant + counterparty wallet address," so a wallet change is treated as a brand-new pairing and won't hit the stale row; if the counterparty's identity changes without the wallet changing, that row needs manual update/removal |
| **On-chain hash sync endpoint returns 404** | `PATCH /resources/kyt/txns/{kytTxnId}/data` returns 404 for existing records on the sandbox account; if production has the same restriction, the hash simply never syncs back (the TR record itself, already submitted/approved, is unaffected) | The code path itself has been verified correct; confirm with the Sumsub customer success team whether the account needs a separate feature toggle (see Section 9) |
| **Counterparty profile capture depends on webhook arrival order** | Capture requires the `applicantKytTxnCreated` and `applicantKytTxnApproved` webhooks to arrive in order; if Sumsub never sends the former, or the order is unusual, this transaction's counterparty profile simply won't be captured (the current transaction's own TR submission is unaffected — only whether the *next* transfer can hit Branch 1) | Shares the same webhook-reception infrastructure (signature verification/retry semantics) as freeze/unfreeze coordination; a missed capture just falls back to Branch 2 next time, without interrupting the flow |

---

*End of document — update the version number and changelog when this document is revised*
