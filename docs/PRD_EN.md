# Product Requirements Document (PRD)

**Project**: Fireblocks × Sumsub Travel Rule Compliance Integration Platform  
**Document Version**: v1.0  
**Date**: 2026-07-03  
**Status**: Draft  
**Owner**: Richie Ruan

---

## 1. Background & Objectives

### 1.1 Business Background

Cryptocurrency regulators require Virtual Asset Service Providers (VASPs) to disclose originator and beneficiary identity information for cross-institution asset transfers — commonly known as the **Travel Rule (FATF Recommendation 16)**. In the current workflow, Fireblocks handles on-chain transaction execution as an institutional-grade digital asset custody platform, while Sumsub provides KYC/KYT and Travel Rule data collection services as a RegTech platform. These two systems currently lack an automated integration.

**Core Pain Points**:
- After Fireblocks completes a transaction, the compliance team must manually initiate the Travel Rule process in Sumsub — this is inefficient and prone to omissions
- Users receive no real-time notification when a transaction occurs, and must manually access the Sumsub SDK link to complete Travel Rule confirmation

### 1.2 Product Goals

Build a **webhook-driven automated compliance middleware** that achieves:

| Goal | Description |
|------|-------------|
| Auto-trigger | Automatically invoke the Sumsub Travel Rule API when a Fireblocks transaction occurs |
| User notification | Send the Sumsub WebSDK confirmation link to the relevant user via email |
| Dual-environment support | A single codebase supports switching between Sandbox and Production environments |
| Observability | Provide a webhook event log panel and API debugging tools for development and operations |

### 1.3 Success Metrics (KPI)

- Automatic Travel Rule trigger rate ≥ 99% upon transaction creation
- Email delivery to user ≤ 30 seconds after transaction creation
- Webhook signature verification coverage = 100% (prevents forged events)

---

## 2. User Roles & Use Cases

### 2.1 User Roles

| Role | Description | Primary Entry Point |
|------|-------------|---------------------|
| **End User** | Customers performing crypto deposits/withdrawals | Travel Rule confirmation link in email |
| **Compliance Ops** | Monitors Travel Rule compliance status; handles exception cases | Sumsub Cockpit |
| **Developer** | Integration debugging; testing Webhooks and APIs | API Tester, Test Cases pages |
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
Direct API submission    Create Applicant               │
(applicantId known)          ↓                          │
                       Generate WebSDK Token            │
                             ↓                          │
                       Send email to user               │
                       (with SDK confirmation link)     │
                             ↓
                   User clicks link → Completes Travel Rule confirmation
```

#### Use Case B: Inbound Transaction

When Fireblocks receives an external transfer, the system identifies it as inbound and sends a transaction notification email to the default notification address. No action is required from the user — this is for record-keeping only.

#### Use Case C: Manual Test Trigger

Developers can simulate Webhook events via `/api/fireblocks/test/outbound` and `/api/fireblocks/test/inbound` without relying on real Fireblocks transactions.

---

## 3. Functional Requirements

### 3.1 Core Feature Modules

#### F-01: Fireblocks Webhook Reception & Verification

- Receive Fireblocks-pushed Webhook events (compatible with both new `eventType` format and legacy `type` format)
- Verify the `fireblocks-signature` header using RSA-SHA512 public key; reject invalid requests
- Return HTTP 200 immediately and process business logic asynchronously (prevents Fireblocks from retrying on timeout)
- Only process `TRANSACTION_CREATED` / `transaction.created` events with `operation=TRANSFER`

**Endpoint**: `POST /api/fireblocks/webhook`

#### F-02: Transaction Info Parsing

- Extract from Webhook `data` field: sender wallet, receiver wallet, amount, asset type, transaction ID
- Direction detection: external address → internal Vault = inbound; internal Vault → external address = outbound
- Wallet address resolution priority:
  1. `data.sourceAddress` / `data.destinationAddress` (directly provided)
  2. Call Fireblocks REST API to look up Vault address (requires `FIREBLOCKS_API_KEY` configuration)
  3. `data.source.walletId` / `data.destination.walletId` (fallback)
- User email extraction: if `customerRefId` contains `@` it is used as the email; otherwise `DEFAULT_NOTIFY_EMAIL` is used

#### F-03: Travel Rule Dual-Branch Processing

**Branch 1 (Direct Submission)**
- Trigger condition: sender wallet address already has an existing record in Sumsub KYT
- Action: Call `POST /resources/kyt/txns` to submit a Travel Rule record directly
- No user action required; compliance record is created automatically

**Branch 2 (WebSDK Guided)**
- Trigger condition: sender wallet is new with no existing KYT record
- Actions:
  1. Find or create a Sumsub Applicant (`externalUserId` = Fireblocks userId)
  2. Call `POST /resources/tr/sdk/init` to generate a WebSDK Token
  3. Send a notification email to the user containing the SDK link
- User must click the link in the email and complete the Travel Rule information form in the Sumsub WebSDK

#### F-04: Sumsub Webhook Reception

- Receive Travel Rule status change events pushed by Sumsub
- Verify `x-payload-digest` signature using HMAC-SHA256
- Cache the most recent 50 events in memory for frontend polling

**Endpoint**: `POST /api/tr/webhook`

#### F-05: Email Notification

- Outbound → Branch 2: Send an HTML email with the WebSDK confirmation link (configurable TTL, default 1 hour)
- Inbound: Send a transaction notification email (informing recipient of an incoming transfer)
- Supports email resend: `POST /api/fireblocks/resend-email`
- Email service connects via SMTP (development environment uses Mailtrap sandbox)

#### F-06: Sumsub API Proxy

- Provides a generic API proxy endpoint so that the frontend does not need to handle signing
- Supports GET / POST / DELETE / PATCH methods
- Automatically selects credentials based on the `env` parameter (`sandbox` / `production`) in the request

**Endpoint**: `POST /api/tr/proxy`

#### F-07: Travel Rule SDK Frontend Page

- Embeds the Sumsub WebSDK (loaded via `<script>` tag with `sns-websdk-builder.js`)
- Supports URL parameters for pre-filling transaction information (`token`, `direction`, `amount`, `currencyCode`, etc.)
- Supports Sandbox / Production environment switching
- Displays real-time Sumsub Webhook event logs (polls `/api/tr/webhook/recent`)

**Page**: `/travel-rule.html`

#### F-08: Developer Tools

| Tool | Path | Function |
|------|------|----------|
| API Tester | `/api-tester.html` | Visual interface to call all backend APIs; view request/response |
| Test Cases | `/test-cases.html` | Pre-built test scenarios; one-click execution with result validation |
| Simulate Outbound | `POST /api/fireblocks/test/outbound` | Construct an outbound Webhook to trigger the full flow |
| Simulate Inbound | `POST /api/fireblocks/test/inbound` | Construct an inbound Webhook to trigger notification email |
| CLI Test Script | `npm run test:mock` | One-command CLI test; supports Branch 1 / Branch 2 |

### 3.2 Supporting Features

#### F-09: Health Check

`GET /health` returns service status and Sumsub credential configuration state.

#### F-10: Metadata Endpoint

`GET /api/tr/meta` returns the list of available environments and Travel Rule Level names, enabling the frontend to render the environment selector.

#### F-11: Applicant Management

- Supports both Individual and Company applicant types
- Reuses existing Applicants when found, avoiding duplicate creation
- Allows specifying `levelName` (Travel Rule SDK flow name) at creation time

---

## 4. Non-Functional Requirements

| Category | Requirement |
|----------|-------------|
| **Security** | Fireblocks Webhook signature verification (RSA-SHA512); Sumsub Webhook signature verification (HMAC-SHA256); Fireblocks API calls use RS256 JWT authentication |
| **Reliability** | Webhook returns HTTP 200 immediately to prevent timeout-triggered retries; in-memory event cache supports email resend |
| **Scalability** | Sandbox/Production credentials are independent; environment switching requires no downtime |
| **Observability** | Morgan HTTP logging; structured console logs (with module prefix); Webhook event history panel |
| **Deployment** | One-command deployment with Docker Compose; ngrok for automatic tunneling (development only) |
| **Configuration Management** | All sensitive configuration is centralized in `.env`; never hardcoded |

---

## 5. Technical Architecture

### 5.1 System Architecture Diagram

```
┌─────────────────────────────────────────────────────────────┐
│                      External Systems                        │
│  Fireblocks Cloud ─────────────── Sumsub Cloud              │
│  (Transaction Execution)  Webhook  (KYC/Travel Rule)         │
└──────────────┬──────────────────────────┬───────────────────┘
               │ Webhook Push              │ API Calls
               ▼                          ▼
┌─────────────────────────────────────────────────────────────┐
│               This System (Node.js Express)                  │
│                                                              │
│  POST /api/fireblocks/webhook                                │
│      ↓                                                       │
│  fireblocks.js (signature verification → event parsing)      │
│      ↓                                                       │
│  tr.js service (Branch 1 / 2 business logic)                 │
│      ↓                    ↓                                  │
│  Sumsub API          nodemailer                              │
│  (KYT/TR)            (email sending)                         │
│                                                              │
│  GET  /travel-rule.html  (user frontend: WebSDK embedded)    │
│  POST /api/tr/proxy      (API proxy)                         │
│  GET  /health            (health check)                      │
└───────────────────────────┬─────────────────────────────────┘
                            │ Docker Network
               ┌────────────┼────────────┐
               ▼            ▼            ▼
          PostgreSQL       Redis       ngrok
          (users/records) (cache/session) (tunneling)
```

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

### 6.2 In-Memory Data Structure

**fbWebhookStore** (most recent 20 Fireblocks events)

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
  "action": "direct_submit | websdk_created | inbound_notification | skipped",
  "applicantId": "Sumsub applicantId",
  "emailSent": true,
  "emailTo": "recipient email",
  "env": "sandbox | production",
  "source": "real | mock"
}
```

---

## 7. API Endpoint Reference

### 7.1 Fireblocks

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/fireblocks/webhook` | Receive real Fireblocks Webhook |
| POST | `/api/fireblocks/test/outbound` | Simulate outbound transaction test |
| POST | `/api/fireblocks/test/inbound` | Simulate inbound transaction test |
| POST | `/api/fireblocks/resend-email` | Resend TR confirmation email |
| GET | `/api/fireblocks/webhook/recent` | Retrieve recent Webhook events |

### 7.2 Travel Rule (Sumsub)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/tr/proxy` | Generic Sumsub API proxy (backend-signed) |
| GET | `/api/tr/meta` | Retrieve environment and Level metadata |
| POST | `/api/tr/init/out` | Manually trigger outbound TR SDK Token generation |
| POST | `/api/tr/init/in` | Manually trigger inbound TR SDK Token generation |
| GET | `/api/tr/txns` | Query KYT transaction list |
| GET | `/api/tr/txns/:txnId` | Query single transaction details |
| GET | `/api/tr/txns/:txnId/status` | Query TR status |
| POST | `/api/tr/webhook` | Receive Sumsub Webhook |
| GET | `/api/tr/webhook/recent` | Retrieve recent Sumsub events |

### 7.3 Sumsub KYC (Legacy Routes)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/sumsub/access-token` | Generate KYC SDK AccessToken |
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

### 8.2 Email Notification

| Variable | Description |
|----------|-------------|
| `MAILTRAP_HOST` | SMTP server address |
| `MAILTRAP_PORT` | SMTP port |
| `MAILTRAP_USER` | SMTP username |
| `MAILTRAP_PASS` | SMTP password |
| `DEFAULT_NOTIFY_EMAIL` | Default notification recipient |

### 8.3 Fireblocks

| Variable | Description |
|----------|-------------|
| `FIREBLOCKS_API_KEY` | Fireblocks REST API Key |
| `auth/fireblocks_secret.key` | Fireblocks RSA private key file (PEM format) |

### 8.4 Production-Only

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
| Redis integration | Redis is included in docker-compose but unused; wire it in if session management or distributed caching is needed |
| Travel Rule Level confirmation | Confirm the TR Level Name with Sumsub for the production environment; configure via `TR_LEVEL_NAME` |
| SDK Token TTL | Default is 3600 seconds (1 hour); adjust via `TR_SDK_TTL_SECS` based on business requirements |

---

## 10. Risks & Constraints

| Risk | Impact | Mitigation |
|------|--------|-----------|
| Webhook signature bypass | Forged transaction events trigger compliance flow | RSA-SHA512 enforced verification; disable test endpoints in production |
| SDK Token leakage | Anyone with the token can access the user's TR confirmation page | Token has a TTL and auto-expires; link is delivered via single-recipient email |
| In-memory cache loss | Service restart causes Webhook history to be lost | Integrate PostgreSQL for persistence in production |
| Email not configured | TR email cannot be sent for outbound transactions | System logs a warning and continues; set up monitoring alerts |
| Fireblocks API rate limits | Wallet address lookup frequency may be throttled | Cache address lookup results locally (current implementation re-queries each time; optimization possible) |

---

*End of document — update the version number and changelog when this document is revised*
