# Integration & Usage Guide

**Project**: Fireblocks × Sumsub Travel Rule Compliance Integration Platform  
**Version**: v1.0  
**Audience**: Backend Developers, DevOps Engineers, Compliance Technology Integration Teams  
**Last Updated**: 2026-07-03

---

## Table of Contents

1. [Quick Start](#1-quick-start)
2. [Environment Variable Configuration](#2-environment-variable-configuration)
3. [Core Module Reference](#3-core-module-reference)
4. [API Usage Guide](#4-api-usage-guide)
5. [Frontend Pages Guide](#5-frontend-pages-guide)
6. [Webhook Integration](#6-webhook-integration)
7. [Testing & Debugging](#7-testing--debugging)
8. [Production Integration Checklist](#8-production-integration-checklist)

---

## 1. Quick Start

### 1.1 Prerequisites

- Docker & Docker Compose (Docker Desktop recommended)
- Node.js 20+ (local development)
- Sumsub account (Sandbox App Token + Secret Key)
- Fireblocks account (API Key + RSA private key — optional but recommended)
- Mailtrap account (email sandbox testing — free tier available)

### 1.2 Configure .env

Replace the required fields in `.env` with your own credentials:

```bash
# Required: Sumsub Sandbox credentials
SUMSUB_APP_TOKEN=sbx:your_app_token
SUMSUB_SECRET_KEY=your_secret_key

# Required: Application public URL
# Development: use ngrok auto-generated URL; Production: use your real domain
APP_BASE_URL=https://your-ngrok-domain.ngrok-free.dev

# Required: Sumsub Webhook verification secret
# Set this to the secret shown in the Sumsub Console → Webhooks page
WEBHOOK_SECRET=your_webhook_secret

# Email notifications (Mailtrap sandbox)
MAILTRAP_HOST=sandbox.smtp.mailtrap.io
MAILTRAP_PORT=2525
MAILTRAP_USER=your_mailtrap_user
MAILTRAP_PASS=your_mailtrap_pass
DEFAULT_NOTIFY_EMAIL=your_email@example.com

# Fireblocks (optional — required for Vault wallet address lookup)
FIREBLOCKS_API_KEY=your_fireblocks_api_key
```

### 1.3 Start with Docker Compose

```bash
# Start all services (app + postgres + redis + ngrok)
docker compose up -d

# Tail application logs
docker compose logs -f app

# Verify service is running
curl http://localhost:3000/health
```

**Expected response**:
```json
{
  "status": "ok",
  "timestamp": "2026-07-03T...",
  "config": {
    "apiUrl": "https://api.sumsub.com",
    "tokenConfigured": true,
    "secretConfigured": true
  }
}
```

### 1.4 Start Locally (without Docker)

```bash
npm install
npm run dev      # Hot-reload via nodemon
# or
npm start        # Production mode
```

### 1.5 Get the ngrok Public URL

```bash
# Open the ngrok management dashboard
open http://localhost:4040

# Or fetch it via the API
curl http://localhost:3000/api/ngrok-url
```

Copy the returned `https://xxxx.ngrok-free.dev` URL and set it in:
1. `.env` → `APP_BASE_URL`
2. Sumsub Console → Webhook URL (see Section 6)
3. Fireblocks Console → Webhook URL (see Section 6)

---

## 2. Environment Variable Configuration

### 2.1 Full Variable Reference

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `SUMSUB_APP_TOKEN` | Yes | — | Sumsub Sandbox App Token (prefixed with `sbx:`) |
| `SUMSUB_SECRET_KEY` | Yes | — | Sumsub Sandbox Secret Key |
| `SUMSUB_API_URL` | No | `https://api.sumsub.com` | Sumsub API base URL |
| `SUMSUB_APP_TOKEN_PRODUCTION` | No | — | Production App Token (required to enable production mode) |
| `SUMSUB_SECRET_KEY_PRODUCTION` | No | — | Production Secret Key |
| `APP_BASE_URL` | Yes | `http://localhost:3000` | Application public URL; used to build SDK links in emails |
| `PORT` | No | `3000` | HTTP listen port |
| `WEBHOOK_SECRET` | Yes | — | Sumsub Webhook HMAC-SHA256 verification secret |
| `TR_LEVEL_NAME` | No | `travel-rule-sdk` | Travel Rule SDK Flow name |
| `TR_LEVEL_NAMES` | No | same as above | Multiple levels separated by commas (for frontend dropdown) |
| `TR_SDK_TTL_SECS` | No | `3600` | SDK Token validity period in seconds |
| `FIREBLOCKS_API_KEY` | No | — | Fireblocks REST API Key |
| `FIREBLOCKS_PUBLIC_KEY` | No | Built-in sandbox key | Production Webhook RSA public key (PEM format) |
| `MAILTRAP_HOST` | No | `sandbox.smtp.mailtrap.io` | SMTP server hostname |
| `MAILTRAP_PORT` | No | `2525` | SMTP port |
| `MAILTRAP_USER` | No | — | SMTP username |
| `MAILTRAP_PASS` | No | — | SMTP password |
| `EMAIL_FROM_NAME` | No | `Travel Rule System` | Sender display name |
| `EMAIL_FROM_ADDRESS` | No | `noreply@example.com` | Sender email address |
| `DEFAULT_NOTIFY_EMAIL` | No | — | Fallback notification recipient when no user email is found |
| `DATABASE_URL` | No | — | PostgreSQL connection string (reserved) |
| `REDIS_URL` | No | `redis://redis:6379` | Redis connection string (reserved) |
| `NGROK_AUTHTOKEN` | No | — | ngrok auth token (development environment) |
| `LOG_LEVEL` | No | `debug` | Log level |
| `NODE_ENV` | No | `development` | Runtime environment |

### 2.2 Fireblocks Private Key Setup

Fireblocks REST API uses RS256 JWT authentication. The private key file must be placed at:

```
auth/fireblocks_secret.key    ← RSA private key in PEM format
```

Download the private key from Fireblocks Console → Settings → API Keys, rename it, and place it at this path. Docker already mounts this directory via `volumes`.

---

## 3. Core Module Reference

### 3.1 config.js — Configuration Center

**File**: [src/config.js](../src/config.js)

All environment variables are parsed here. Other modules access configuration via `require('./config')`. Reading `process.env` directly in other files is discouraged.

**Key structure**:
```javascript
config.sumsub.environments.sandbox    // Sandbox credentials
config.sumsub.environments.production // Production credentials
config.fireblocks.publicKey           // Webhook signature verification public key
config.fireblocks.apiKey              // REST API Key
config.mail.*                         // Email configuration
config.app.baseUrl                    // Application public URL
```

**Multi-environment switching**: All API calls accept an optional `env` parameter (`'sandbox'` | `'production'`). `config.sumsub.defaultEnv` is used when no `env` is specified.

### 3.2 tr.js — Travel Rule Core Module

**File**: [src/tr.js](../src/tr.js)

This is the most critical business module in the system. It serves two purposes:

**Role A: Express Router (`/api/tr/*`)**

Mounted on Express via `module.exports = router`.

**Role B: Service Functions (called by fireblocks.js)**

Exported via `module.exports.service` — the primary inter-module communication interface:

```javascript
const trService = require('./tr').service;

trService.findExistingCase(walletAddress, env)          // Look up an existing KYT case
trService.getApplicant(applicantId, env)                // Get Applicant details
trService.getOrCreateApplicant(userId, options)         // Find or create an Applicant
trService.submitTravelRuleDirect(applicantId, txnInfo, env)  // Branch 1: direct TR submission
trService.initWebSDKToken(userId, txnInfo, env)         // Branch 2: generate WebSDK Token
```

**Sumsub API Signing Mechanism**:

Every API call automatically generates HMAC-SHA256 signature headers:

```
X-App-Token:      <appToken>
X-App-Access-Ts:  <unix_timestamp>
X-App-Access-Sig: HMAC-SHA256(secretKey, ts + METHOD + path + bodyStr)
```

Signing logic is implemented in the `sign()` function ([src/tr.js:32-43](../src/tr.js)). Callers do not need to handle this.

### 3.3 fireblocks.js — Fireblocks Webhook Handler

**File**: [src/fireblocks.js](../src/fireblocks.js)

**Core function call chain**:

```
POST /api/fireblocks/webhook
  ↓
verifyFireblocksSignature()      ← RSA-SHA512 signature verification
  ↓
parseWebhookPayload()            ← Supports new & legacy event formats
  ↓
handleTransactionCreated()       ← Main business logic
  ↓
extractTxnInfo()                 ← Normalize transaction info
  ↓
if direction === 'in':
    sendTREmail(sdkToken=null)   ← Inbound: send notification email
else:
    trService.findExistingCase()
      ├── found=true → submitTravelRuleDirect()    ← Branch 1
      └── found=false → getOrCreateApplicant()
                           ↓
                        initWebSDKToken()           ← Branch 2
                           ↓
                        sendTREmail(token)          ← Send SDK link email
```

**Fireblocks Webhook Signature Verification** ([src/fireblocks.js:297-307](../src/fireblocks.js)):

```javascript
// Verify the fireblocks-signature header (Base64-encoded) using RSA public key
crypto.createVerify('RSA-SHA512')
  .update(rawBodyString)
  .verify(publicKey, signature, 'base64')
```

In production, you **must** set `FIREBLOCKS_PUBLIC_KEY` to the production public key. Sandbox and production use different keys.

### 3.4 fireblocks-client.js — Fireblocks REST API Client

**File**: [src/fireblocks-client.js](../src/fireblocks-client.js)

Only active when both `FIREBLOCKS_API_KEY` and the private key file are configured (checked via `isConfigured()`).

Primary function: looks up on-chain wallet addresses for Vault accounts. Used as a supplement when `sourceAddress` / `destinationAddress` are absent in the Webhook payload.

**JWT Authentication Format**:

```
Header: X-API-Key: <apiKey>
Header: Authorization: Bearer <jwt>

JWT payload:
{
  "uri": "/v1/vault/accounts/...",
  "nonce": "<uuid>",
  "iat": <now>,
  "exp": <now+30>,
  "sub": "<apiKey>",
  "bodyHash": "<sha256(body)>"
}
```

The JWT is signed with the RSA private key from `auth/fireblocks_secret.key` using the RS256 algorithm, with a 30-second TTL.

### 3.5 index.js — Application Entry Point

**File**: [src/index.js](../src/index.js)

Responsible for Express app initialization, middleware configuration, route mounting, and legacy KYC endpoints.

**Middleware Note**:

```javascript
// Webhook endpoints require raw body for signature verification;
// all other routes use JSON parsing
app.use((req, res, next) => {
  if (req.path.startsWith('/api/tr/webhook')
   || req.path.startsWith('/api/fireblocks/webhook')) return next();
  express.json()(req, res, next);
});
```

If you add a new endpoint that requires Webhook signature verification, you must add its path to this check.

---

## 4. API Usage Guide

### 4.1 Generate a Travel Rule SDK Token (Outbound)

**Purpose**: Manually generate a TR confirmation link for a specific user. Typically called by a backend management system.

```bash
POST /api/tr/init/out
Content-Type: application/json

{
  "userId": "user_001",                          # Required: used to find/create Applicant
  "applicantWalletAddress": "0xFromWallet",      # Required: sender wallet
  "counterpartyWalletAddress": "0xToWallet",     # Required: receiver wallet
  "amount": 1.5,                                 # Required: transaction amount
  "currencyCode": "ETH",                         # Required: asset/currency code
  "txnId": "optional_tx_hash",                   # Optional: on-chain transaction hash
  "email": "user@example.com",                   # Optional: send email to this address
  "name": "John Smith",                          # Optional: greeting name in email
  "env": "sandbox",                              # Optional: defaults to sandbox
  "levelName": "travel-rule-sdk"                 # Optional: TR Level name
}
```

**Success response**:
```json
{
  "success": true,
  "data": {
    "token": "eyJ...",         // WebSDK Token — pass to the frontend SDK
    "_emailSent": true,        // Whether an email was sent
    "_sdkUrl": "https://..."   // Full SDK confirmation link
  }
}
```

### 4.2 Query KYT Transaction List

```bash
GET /api/tr/txns?limit=10&offset=0&direction=out&env=sandbox
```

**Parameters**:
- `limit`: page size (default 10)
- `direction`: `in` / `out` (optional; omit to return all)
- `wallet`: filter by sender wallet address

### 4.3 Generic API Proxy (Debugging)

```bash
POST /api/tr/proxy
Content-Type: application/json

{
  "method": "GET",
  "path": "/resources/kyt/txns/list?limit=5",
  "env": "sandbox"
}
```

The proxy automatically adds Sumsub signature headers to the request. The frontend does not need to handle authentication. Supports GET / POST / DELETE / PATCH.

### 4.4 Resend TR Email

```bash
POST /api/fireblocks/resend-email
Content-Type: application/json

{
  "index": 0,                       # Event index in fbWebhookStore (0 = most recent)
  "email": "other@example.com"     # Optional: override the original recipient
}
```

For outbound events, the system regenerates a fresh WebSDK Token and sends a new email.

### 4.5 Simulate an Outbound Transaction

```bash
POST /api/fireblocks/test/outbound
Content-Type: application/json

{
  "fromWallet": "0xSenderAddress",
  "toWallet": "0xReceiverAddress",
  "amount": "1.5",
  "asset": "ETH",
  "email": "user@example.com",
  "name": "Test User",
  "env": "sandbox"
}
```

This endpoint triggers exactly the same business logic as a real Webhook, but skips signature verification.

---

## 5. Frontend Pages Guide

### 5.1 Travel Rule Confirmation Page `/travel-rule.html`

**Purpose**: The page where end users complete their Travel Rule information. Typically accessed via a link in an email.

**URL Parameters**:

| Parameter | Description | Required |
|-----------|-------------|----------|
| `token` | Sumsub WebSDK Token | Yes |
| `direction` | `out` (outbound) / `in` (inbound) | No |
| `userId` | User identifier | No |
| `amount` | Transaction amount (display only) | No |
| `currency` | Asset code (display only) | No |
| `fromWallet` | Sender wallet address (display only) | No |
| `toWallet` | Receiver wallet address (display only) | No |
| `txnId` | Transaction ID (display only) | No |

**Example link**:
```
https://your-app.com/travel-rule.html?token=eyJ...&direction=out&amount=1.5&currency=ETH
```

**Page Tabs**:
- **SDK Verification**: Loads the Sumsub WebSDK; user completes the TR information form
- **Outbound SDK**: Manually generate an outbound SDK Token (for development testing)
- **Inbound SDK**: Manually generate an inbound SDK Token
- **Transaction Records**: Query KYT transaction history
- **Webhook Log**: Real-time view of Sumsub-pushed events

### 5.2 API Tester `/api-tester.html`

Provides a visual interface for calling all backend APIs — ideal for development debugging:

- Left panel: API list grouped by category, with search
- Right panel: Request form with auto-filled example parameters
- Highlighted response display
- Supports Sandbox / Production environment switching

### 5.3 Test Cases Page `/test-cases.html`

Pre-built integration test scenarios, including:
- Outbound flow (Branch 1 / Branch 2)
- Inbound notification
- WebSDK Token generation
- Webhook reception verification

Each test case runs independently and automatically validates results against expected outputs.

---

## 6. Webhook Integration

### 6.1 Configuring the Sumsub Webhook

1. Log into the [Sumsub Console](https://cockpit.sumsub.com) → Settings → Webhooks
2. Add Webhook URL: `https://your-app.com/api/tr/webhook`
3. Copy the Sumsub-generated Webhook Secret and set it as `WEBHOOK_SECRET` in `.env`
4. Select the event types to subscribe to (at minimum, include Travel Rule-related events)

**Signature Verification**: Sumsub sends an HMAC-SHA256 signature in the `x-payload-digest` header on every Webhook request:

```
HMAC-SHA256(WEBHOOK_SECRET, rawBody) → hex string
```

The system verifies this automatically and returns HTTP 403 on mismatch.

### 6.2 Configuring the Fireblocks Webhook

1. Log into the [Fireblocks Console](https://console.fireblocks.io) → Settings → Webhooks
2. Add Webhook URL: `https://your-app.com/api/fireblocks/webhook`
3. Select event type: `TRANSACTION_CREATED`

**Signature Verification**: Fireblocks uses RSA-SHA512 asymmetric signing. The signature is delivered via the `fireblocks-signature` header as a Base64-encoded string.

**Obtaining the Production Public Key**:
- Sandbox key: already built into `src/config.js` (`FIREBLOCKS_SANDBOX_PUBLIC_KEY`)
- Production key: download from Fireblocks Console and configure via the `FIREBLOCKS_PUBLIC_KEY` environment variable (PEM format)

**Important**: The Webhook handler returns HTTP 200 **before** executing business logic, which prevents Fireblocks from retrying due to processing timeouts.

### 6.3 User Email Extraction Rules

Fireblocks Webhook payloads do not include user email addresses. The system extracts them using the following priority:

```
data.customerRefId          → used as email if it contains '@'
data.source.customerRefId   → used as email if it contains '@'
↓ (when none of the above apply)
DEFAULT_NOTIFY_EMAIL        → fallback configured in .env
```

**Integration Recommendation**: When creating a Fireblocks transaction, set the user's email address as the transaction's `customerRefId` field. The system will automatically extract it and send the Travel Rule email to that address.

---

## 7. Testing & Debugging

### 7.1 CLI Test Script

```bash
# Test the full outbound flow (Branch 2: new wallet)
npm run test:mock

# Test outbound flow and send notification email
npm run test:mock:email

# Test Branch 1 (find wallet with existing KYT record; submit TR directly)
npm run test:mock:branch1

# Custom parameters
node scripts/test-mock-tr.js \
  --email=you@example.com \
  --amount=5 \
  --asset=BTC \
  --name="Test User"
```

### 7.2 Verify Sumsub Connectivity

```bash
# Health check (confirms credentials are configured)
curl http://localhost:3000/health

# Query KYT transaction list (verifies API connectivity)
curl "http://localhost:3000/api/tr/txns?limit=5"

# Get metadata (confirms environment configuration)
curl http://localhost:3000/api/tr/meta
```

### 7.3 View Webhook Event History

```bash
# Most recent Fireblocks Webhook events
curl http://localhost:3000/api/fireblocks/webhook/recent

# Most recent Sumsub Webhook events
curl http://localhost:3000/api/tr/webhook/recent
```

### 7.4 Manually Trigger Test Scenarios

**Scenario: Outbound → New wallet → Send email (Branch 2)**

```bash
curl -X POST http://localhost:3000/api/fireblocks/test/outbound \
  -H "Content-Type: application/json" \
  -d '{
    "fromWallet": "0xNewSenderWallet_001",
    "toWallet": "0xReceiverWallet",
    "amount": "1.5",
    "asset": "ETH",
    "email": "test@example.com",
    "name": "Test User"
  }'
```

**Expected response**:
```json
{
  "success": true,
  "result": {
    "action": "websdk_created",
    "applicantId": "6...",
    "emailSent": true,
    "emailTo": "test@example.com"
  },
  "redirectUrl": "https://your-app.com/travel-rule.html?..."
}
```

**Scenario: Inbound → Send notification email**

```bash
curl -X POST http://localhost:3000/api/fireblocks/test/inbound \
  -H "Content-Type: application/json" \
  -d '{
    "fromWallet": "0xExternalSender",
    "toWallet": "0xOurVault",
    "amount": "2.0",
    "asset": "USDC",
    "email": "test@example.com"
  }'
```

### 7.5 Common Issues & Troubleshooting

**Issue: Sumsub API returns 401**
- Verify `SUMSUB_APP_TOKEN` and `SUMSUB_SECRET_KEY` in `.env` are correct
- Confirm you are using a sandbox Token (prefixed with `sbx:`) rather than a production Token

**Issue: Email not received**
- Check that `MAILTRAP_USER` / `MAILTRAP_PASS` are correct
- Sandbox emails are delivered to the Mailtrap inbox (not a real mailbox) — log into [mailtrap.io](https://mailtrap.io) to view them
- Confirm `DEFAULT_NOTIFY_EMAIL` is set (used when no `email` parameter is passed in test requests)

**Issue: ngrok URL differs from `APP_BASE_URL` in `.env`**
- ngrok generates a new URL on each restart; `APP_BASE_URL` must be updated accordingly
- Consider upgrading to a paid ngrok plan for a fixed domain to avoid this

**Issue: Fireblocks Webhook signature verification fails**
- Sandbox events require the sandbox public key (already built in)
- Production events require `FIREBLOCKS_PUBLIC_KEY` to be set to the production key
- Confirm the Webhook endpoint receives a raw body (Express is already configured for this endpoint)

---

## 8. Production Integration Checklist

Complete all steps below before going live in a production environment.

### 8.1 Sumsub Configuration

- [ ] Create an App in the Sumsub production console; obtain the production `APP_TOKEN` and `SECRET_KEY`
- [ ] Set `SUMSUB_APP_TOKEN_PRODUCTION` and `SUMSUB_SECRET_KEY_PRODUCTION`
- [ ] Configure the Webhook URL in the Sumsub production console: `https://prod-domain.com/api/tr/webhook`
- [ ] Copy the production Webhook Secret and set `WEBHOOK_SECRET`
- [ ] Confirm the production Travel Rule Level name and set `TR_LEVEL_NAME`
- [ ] Adjust `TR_SDK_TTL_SECS` based on business requirements (default: 1 hour)

### 8.2 Fireblocks Configuration

- [ ] Obtain the production Fireblocks API Key and set `FIREBLOCKS_API_KEY`
- [ ] Download the production RSA private key and place it at `auth/fireblocks_secret.key`
- [ ] Obtain the production Webhook public key (PEM format) and set `FIREBLOCKS_PUBLIC_KEY`
- [ ] Configure the Webhook URL in Fireblocks Console: `https://prod-domain.com/api/fireblocks/webhook`
- [ ] Subscribe to the `TRANSACTION_CREATED` event type

### 8.3 Email Service

- [ ] Replace Mailtrap with a production SMTP provider (SendGrid / AWS SES / Postmark, etc.)
- [ ] Update `MAILTRAP_HOST` / `MAILTRAP_PORT` / `MAILTRAP_USER` / `MAILTRAP_PASS`
- [ ] Configure sender information: `EMAIL_FROM_NAME` / `EMAIL_FROM_ADDRESS`
- [ ] Set up SPF / DKIM DNS records for your sending domain to prevent emails landing in spam
- [ ] Set `DEFAULT_NOTIFY_EMAIL` to the compliance team's email address

### 8.4 Application Deployment

- [ ] Set `APP_BASE_URL` to the production domain (`https://prod-domain.com`)
- [ ] Configure HTTPS (TLS certificate) — the Sumsub SDK requires an HTTPS environment
- [ ] Remove the `ngrok` service (delete the ngrok section from `docker-compose.yml`)
- [ ] Set `NODE_ENV=production` and `LOG_LEVEL=info`
- [ ] Set container restart policy to `restart: always`

### 8.5 Data Persistence (Recommended)

- [ ] Complete PostgreSQL integration to write Webhook events to the database (replaces in-memory cache)
- [ ] Configure a database backup strategy
- [ ] Enable Redis persistence (AOF mode) to prevent cache loss on restart

### 8.6 Monitoring & Alerting

- [ ] Configure external health checks on the `/health` endpoint (every 30 seconds)
- [ ] Monitor the Webhook signature verification failure rate (alert on any failures)
- [ ] Monitor the email delivery failure rate
- [ ] Set up Sumsub TR status change alerts (via Sumsub Webhooks)

### 8.7 Security Hardening

- [ ] Disable or restrict access to test endpoints (`/api/fireblocks/test/*`) in production
- [ ] Confirm `.env` is excluded from version control (already in `.gitignore`)
- [ ] Rotate API Keys and Webhook Secrets on a regular schedule
- [ ] Restrict Docker container networking to expose only necessary ports

---

## Appendix: Project File Structure

```
sumsub_test_env/
├── src/
│   ├── index.js              # Application entry point; Express server setup
│   ├── config.js             # Configuration center (all env variable parsing)
│   ├── tr.js                 # Travel Rule module (router + service functions)
│   ├── fireblocks.js         # Fireblocks Webhook handler
│   └── fireblocks-client.js  # Fireblocks REST API client (JWT authentication)
├── public/
│   ├── travel-rule.html      # User-facing Travel Rule confirmation page (Sumsub WebSDK)
│   ├── api-tester.html       # Developer API testing tool
│   ├── test-cases.html       # Integration test cases page
│   └── index.html            # Main dashboard
├── scripts/
│   └── test-mock-tr.js       # CLI test script
├── docker/
│   └── init.sql              # PostgreSQL initialization SQL
├── auth/
│   └── fireblocks_secret.key # Fireblocks RSA private key (excluded from Git)
├── react-app/                # React frontend app (standalone Vite project)
├── docs/
│   ├── PRD.md                # Product Requirements Document (Chinese)
│   ├── PRD_EN.md             # Product Requirements Document (English)
│   ├── INTEGRATION_GUIDE.md  # Integration Guide (Chinese)
│   └── INTEGRATION_GUIDE_EN.md  # This document
├── .env                      # Environment variables (excluded from Git)
├── docker-compose.yml        # Docker service orchestration
├── Dockerfile                # Node.js application image
└── package.json              # NPM dependencies and scripts
```

---

*End of document — contact the development team or refer to the official Sumsub / Fireblocks documentation for further assistance*
