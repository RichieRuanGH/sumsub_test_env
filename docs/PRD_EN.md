# Product Requirements Document (PRD)

**Project**: Fireblocks × Sumsub Travel Rule Compliance Integration Platform
**Document Version**: v2.2
**Date**: 2026-07-12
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
        ┌────────────────────┬──────────────────────────┐
        │ Branch 1           │ Branch 2                  │
        │ Wallet has existing│ New wallet, no KYT record │
        │ KYT record         │                           │
        ↓                    ↓                           │
Direct API submission    Check/create Applicant          │
(applicantId known)      (KYC Level by customer type)    │
                             ↓                            │
                       Generate WebSDK Token              │
                             ↓                            │
                       Send email to user                 │
                       (with SDK confirmation link)       │
                             ↓
                   User clicks link → Completes Travel Rule confirmation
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
- Special test amount `0.014`: regardless of the original direction, when this exact amount is detected, sender/receiver wallets are swapped and the transaction is forced into the inbound path — enabling quick verification of the freeze flow without a real inbound transaction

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
- **Test-only**: when the amount is exactly `0.014` and the original direction is not inbound, sender/receiver wallets are automatically swapped and the transaction is forced through the inbound path — useful for testing the freeze flow without a real inbound transaction

#### F-03: Outbound Travel Rule Dual-Branch Processing

**Branch 1 (Direct Submission)**
- Trigger condition: sender wallet address already has an existing record in Sumsub KYT
- Action: Call `POST /resources/kyt/txns` to submit a Travel Rule record directly
- No user action required; compliance record is created automatically

**Branch 2 (WebSDK Guided)**
- Trigger condition: sender wallet is new with no existing KYT record
- Actions:
  1. Check/create a Sumsub Applicant (`externalUserId` = Fireblocks userId; KYC/KYB Level auto-selected by customer type, see F-11)
  2. Call `POST /resources/tr/sdk/init` to generate a WebSDK Token
  3. Send a notification email to the user containing the SDK link
- User must click the link in the email and complete the Travel Rule information form in the Sumsub WebSDK

#### F-04: Inbound After Deposit Compliance Interception + Asset Freeze (Core New Capability)

As the beneficiary VASP, when an on-chain deposit arrives without an accompanying Travel Rule data exchange, the system proactively initiates an after-the-fact review and freezes the funds until it clears:

1. **Dedup check**: `findInboundTxn(paymentTxnId, beneficiaryWallet, env, { counterpartyWallet, amount })` queries Sumsub for an existing inbound TR record, avoiding duplicate creation. Query strategy (per Sumsub's "Find specific TR transactions" reference):
   - If `paymentTxnId` is known, it is trusted as the reliable unique key and used alone (plus the fixed `type=travelRule` / `direction=in` filters) — no wallet or amount filters are layered on top
   - If `paymentTxnId` is unavailable, the sender wallet (`data.counterparty.paymentMethod.accountId`), beneficiary wallet (`data.applicant.paymentMethod.accountId`), and amount are all required; the amount uses a range filter (`data.info.amount__gte`/`__lte`) with **±1 tolerance**, not an exact match. If any of the three is missing, the dedup check is skipped and treated as "not found" (better to risk a duplicate creation than a false-positive match against an unrelated transaction)
2. **Submission**:
   - First attempts the direct API: `POST /resources/kyt/txns` (`type=travelRule`, `direction=in`), which requires the Travel Rule rule pack to be enabled in Sumsub Dashboard → Rules Library
   - On HTTP 404 (rule pack not enabled), falls back to the WebSDK approach: check/create the Applicant, then call `POST /resources/tr/sdk/init` (`direction=in`) to generate a confirmation link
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
│    fireblocks-routes.js   tr-routes.js                       │
│      ↓                      ↓                                │
│  webhooks/ (signature verification)                          │
│    fireblocks-signature.js   sumsub-signature.js              │
│      ↓                      ↓                                │
│  services/ (business logic layer, no Express dependency,     │
│             reusable by any caller)                           │
│    fireblocks-transaction-service.js (outbound Branch 1/2 +   │
│      inbound After Deposit orchestration)                     │
│      ↓                ↓                ↓                      │
│    applicant-service.js  travel-rule-service.js  notification- │
│    (KYC/KYB Level)        (TR outbound/inbound)     service.js │
│      ↓                ↓                ↓                      │
│    sumsub-client.js   fireblocks-client.js   freeze-store.js /│
│    (signing+requests)  (JWT+freeze/unfreeze)  fb/tr-event-log  │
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
          (users/records) (cache/session) (tunneling)
```

**Layered dependency direction** (one-directional, no circular references): `routes/` → `webhooks/` + `services/*-service.js` → `services/sumsub-client.js` / `services/fireblocks-client.js`. See Integration Guide Section 3 for the full module reference and Section 4 for "Reusing the Backend Logic Elsewhere."

### 5.2 Technology Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Node.js 20 |
| Web Framework | Express 4 |
| HTTP Client | Axios |
| Email | Nodemailer + Mailtrap (dev) / SMTP (production) |
| Database | PostgreSQL 15 (reserved; not yet strongly required) |
| Cache | Redis 7 (reserved) |
| Containerization | Docker + Docker Compose |
| Public Tunneling | ngrok (development only) |
| Frontend SDK | Sumsub Web SDK (CDN-loaded) |

---

## 6. Data Model

### 6.1 Database Tables (PostgreSQL, Reserved)

**users table**

| Field | Type | Description |
|-------|------|-------------|
| id | SERIAL PK | Auto-increment primary key |
| user_id | VARCHAR(255) UNIQUE | Sumsub externalUserId |
| email | VARCHAR(255) | User email address |
| created_at | TIMESTAMP | Record creation time |

**verification_results table**

| Field | Type | Description |
|-------|------|-------------|
| id | SERIAL PK | Auto-increment primary key |
| user_id | VARCHAR(255) FK | References users table |
| status | VARCHAR(50) | Review status |
| review_result | TEXT | Detailed result JSON |
| created_at | TIMESTAMP | Record creation time |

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

---

## 7. API Endpoint Reference

### 7.1 Fireblocks

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/fireblocks/webhook` | Receive real Fireblocks Webhook |
| POST | `/api/fireblocks/test/outbound` | Simulate outbound transaction test |
| POST | `/api/fireblocks/test/inbound` | Simulate inbound transaction test (triggers the After Deposit flow) |
| POST | `/api/fireblocks/resend-email` | Resend TR/KYC confirmation email |
| POST | `/api/fireblocks/freeze/register` | Manually restore a freeze record (used after a service restart) |
| GET | `/api/fireblocks/webhook/recent` | Retrieve recent Webhook events |

### 7.2 Travel Rule / KYC (Sumsub)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/tr/proxy` | Generic Sumsub API proxy (backend-signed) |
| GET | `/api/tr/meta` | Retrieve environment and Level metadata |
| POST | `/api/tr/init/out` | Manually trigger outbound TR SDK Token generation (supports passing `applicantId` to force reuse) |
| POST | `/api/tr/init/in` | Manually trigger inbound TR SDK Token generation |
| **POST** | **`/api/tr/kyc/access-token`** | **Check/create Applicant and generate a KYC/KYB WebSDK AccessToken (Level auto-selected by customer type)** |
| GET | `/api/tr/txns` | Query KYT transaction list |
| GET | `/api/tr/txns/:txnId` | Query single transaction details |
| GET | `/api/tr/txns/:txnId/status` | Query TR status |
| POST | `/api/tr/webhook` | Receive Sumsub Webhook (TR status changes drive freeze/unfreeze) |
| GET | `/api/tr/webhook/recent` | Retrieve recent Sumsub events |

### 7.3 Sumsub KYC (Legacy Routes)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/sumsub/access-token` | Generate KYC SDK AccessToken (single-environment, legacy) |
| GET | `/api/sumsub/applicant` | Query Applicant by userId |
| GET | `/api/sumsub/applicant/:id/status` | Query document verification status |
| GET | `/api/sumsub/applicant/:id/review` | Query latest review details |
| GET | `/api/ngrok-url` | Get current ngrok public URL |
| GET | `/health` | Service health check |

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

### 8.5 Production-Only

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
| Database persistence | PostgreSQL table schemas are reserved; business code integration is required to persist transaction records |
| **Freeze-state persistence** | `services/freeze-store.js` is currently a pure in-memory `Map` and is wiped on every service restart; before going to production this **must** be migrated to durable storage (SQLite/PostgreSQL/Redis), otherwise already-frozen transactions cannot be auto-unfrozen by a later Sumsub webhook after a restart and require manual intervention |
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

---

*End of document — update the version number and changelog when this document is revised*
