# Fireblocks × Sumsub Travel Rule Compliance Integration Platform

Internal developer guide. This document covers **getting the project running and using it** — the full architecture/module reference, functional requirements, and external-system integration sequence flows each live in their own document under [docs/](docs/).

**中文版**: [README.md](README.md)

---

## What this is

A Node.js/Express backend that wires **Fireblocks** (digital asset custody/transaction execution) and **Sumsub** (KYC/KYB + Travel Rule compliance) together via webhooks, to provide:

- Automatic Travel Rule compliance submission when an outbound transaction occurs — fully automated (skipping the SDK) once the counterparty's identity is already known, otherwise guiding the user through a WebSDK confirmation
- Automatic freezing of inbound funds when Travel Rule data is missing, auto-unfrozen once compliance clears
- Applicant (KYC/KYB) creation with the review Level auto-matched by customer type (individual/company), with approved records persisted
- Automatic sync-back of the on-chain transaction hash to Sumsub once an outbound transfer confirms
- Sumsub wallet address whitelist import and Applicant linking

Stack: Node.js 20 + Express 4, PostgreSQL (optional — degrades gracefully when unconfigured), Redis (reserved), Docker Compose, ngrok (local dev tunneling).

## Documentation map

| Document | Contents |
|----------|----------|
| **This README** | Quick start: configuration, running the app, common commands |
| [docs/INTEGRATION_GUIDE_EN.md](docs/INTEGRATION_GUIDE_EN.md) | Full technical reference: every `src/` file's role, dependency graph, how to reuse the business logic standalone, complete API usage, webhook integration, testing/debugging, production checklist |
| [docs/PRD_EN.md](docs/PRD_EN.md) | Product requirements: business background, use cases, functional requirements (F-01–F-15), data model, risks & constraints |
| [docs/SCENARIOS.md](docs/SCENARIOS.md) | Sequence-flow scenarios for **external system integration**: authentication, whitelist address addition, outbound/inbound Travel Rule end-to-end call sequences |

Chinese counterparts: [INTEGRATION_GUIDE.md](docs/INTEGRATION_GUIDE.md), [PRD.md](docs/PRD.md).

> `react-app/` is a separate, standalone Vite project — out of scope for this README and the documents above.

---

## Quick Start

### 1. Prerequisites

- Docker & Docker Compose (Docker Desktop recommended)
- Or local Node.js 20+ (if running without Docker)
- A Sumsub account (Sandbox App Token + Secret Key)
- A Fireblocks account (API Key + RSA private key) — required for the freeze/unfreeze feature
- An SMTP account (for local dev, [Mailtrap](https://mailtrap.io)'s free sandbox is recommended)

### 2. Configure `.env`

Create a `.env` file at the project root (already excluded via `.gitignore`, never committed). Core required variables:

```bash
# Sumsub Sandbox credentials
SUMSUB_APP_TOKEN=sbx:your_app_token
SUMSUB_SECRET_KEY=your_secret_key

# Public URL for the app (auto-generated ngrok URL locally, real domain in production)
APP_BASE_URL=https://your-ngrok-domain.ngrok-free.dev

# Sumsub webhook verification secret (set on the Sumsub Console's Webhooks page, then paste here)
WEBHOOK_SECRET=your_webhook_secret

# Email (Mailtrap sandbox example)
MAILTRAP_HOST=sandbox.smtp.mailtrap.io
MAILTRAP_PORT=2525
MAILTRAP_USER=your_mailtrap_user
MAILTRAP_PASS=your_mailtrap_pass
DEFAULT_NOTIFY_EMAIL=your_email@example.com

# Fireblocks (required for wallet address lookup + freeze/unfreeze)
FIREBLOCKS_API_KEY=your_fireblocks_api_key
# Only when the default credentials connect to mainnet (default testnet), see docs/ASSET_CODE_MAPPING_EN.md
# FIREBLOCKS_NETWORK_TYPE=mainnet
```

For the full variable reference (optional vars, production-only vars, KYC Level configuration, etc.) see [INTEGRATION_GUIDE_EN.md §2](docs/INTEGRATION_GUIDE_EN.md).

The Fireblocks RSA private key file goes at:

```
auth/fireblocks_secret.key
```

(Download it from Fireblocks Console → Settings → API Keys and rename it into place; Docker already mounts this directory as a volume.)

### 3. Start with Docker Compose (recommended)

```bash
# Start all services (app + postgres + redis + ngrok)
docker compose up -d

# Tail logs
docker compose logs -f app

# Verify it's up
curl http://localhost:3000/health
```

### 4. Or run locally without Docker

```bash
npm install
npm run dev      # nodemon hot reload
# or
npm start        # production mode
```

### 5. Get the ngrok public URL

```bash
open http://localhost:4040          # ngrok admin UI
# or
curl http://localhost:3000/api/ngrok-url
```

Paste the resulting URL back into `.env`'s `APP_BASE_URL`, and configure it as the Webhook URL on both the Sumsub Console and the Fireblocks Console (see [INTEGRATION_GUIDE_EN.md §7](docs/INTEGRATION_GUIDE_EN.md)).

> **Restart after code changes**: `docker compose restart app` is required for changes to take effect (Node's `require()` caches modules at process start; only local `npm run dev` via nodemon hot-reloads). `public/` is served as static assets — editing frontend files does not require a container restart.

---

## Common Commands

```bash
# Lint / unit tests
npm run lint
npm test

# Database migrations
npm run db:migrate
```

> **`npm run test:mock` was removed on 2026-08-19**, along with the
> `POST /api/fireblocks/test/outbound` and `/test/inbound` endpoints. Despite the "mock test" name,
> they invoked the exact same processing chain as the real webhook, with the transaction ID,
> recipient email and other fields supplied entirely by the caller — meaning they could freeze any
> real transaction, email a WebSDK link to any address, and write compliance records into the
> production Sumsub account. See `docs/COMPLIANCE_REVIEW.md` C-03.
>
> To exercise the flow without a real Fireblocks transaction, use instead:
> - a webhook redelivery from the Fireblocks side (keeps full signature verification — closest to production)
> - `POST /api/tr/direct-submit` (manual outbound direct submission)
> - `POST /api/tr/txns/inbound` (manual inbound check, Step B)

A few visual debugging pages are also served locally (static, no build step required):

| Page | Purpose |
|------|---------|
| `/` (index.html) | Main dashboard, health check |
| `/travel-rule.html` | Manual end-to-end test page for outbound/inbound Travel Rule + KYC |
| `/api-tester.html` | Visual tool for calling every backend API |
| `/test-cases.html` | Pre-built integration test cases |

---

## Project Layout

```
src/
├── index.js          # Application entry point
├── config.js         # Configuration center (all env vars parsed here)
├── routes/           # HTTP layer (tr-routes.js / fireblocks-routes.js / wallet-routes.js)
├── services/         # Business logic layer (no Express dependency, reusable standalone)
└── webhooks/         # Webhook signature verification (Sumsub HMAC / Fireblocks RSA)
public/                # Static frontend (plain HTML/JS, no build step)
scripts/               # CLI test scripts
docker/                # PostgreSQL initialization SQL
docs/                  # Detailed documentation (see table above)
```

For what each `src/` file is responsible for, the dependency graph, and how to reuse these business-logic modules directly without starting Express, see [INTEGRATION_GUIDE_EN.md §3 Core Module Reference](docs/INTEGRATION_GUIDE_EN.md) and [§4 Reusing the Backend Logic Elsewhere](docs/INTEGRATION_GUIDE_EN.md).

---

## Troubleshooting

Start with the troubleshooting table in [INTEGRATION_GUIDE_EN.md §8 Testing & Debugging](docs/INTEGRATION_GUIDE_EN.md) (signature mismatches, freeze not taking effect, webhooks not arriving, Sandbox mock documents overwriting real info, etc.) — it covers most common issues. If you're still stuck, reach out to the project owner or ask in the team channel.
