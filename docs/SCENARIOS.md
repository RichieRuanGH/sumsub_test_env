# Integration Scenarios

**Project**: Fireblocks × Sumsub Travel Rule Compliance Integration Platform
**Audience**: external systems integrating with this platform over HTTP — this document does **not** cover the local `public/*.html` demo/test pages, only wire-level API and webhook calls
**Version**: v2.3
**Last Updated**: 2026-07-13

---

## How to read this document

Each scenario below is written as a sequence of numbered steps between four possible actors:

- **External System** — the third-party system integrating with this platform (e.g. an exchange back office, a wallet management system)
- **Platform** — this application (`src/`), reachable at `APP_BASE_URL`
- **Sumsub** — `https://api.sumsub.com` (or the production API URL configured for the account)
- **Fireblocks** — `https://api.fireblocks.io`

Steps prefixed `→ Platform` are calls an external system makes to **this platform's own API** (the integration surface). Steps prefixed `→ Sumsub` / `→ Fireblocks` are calls this platform makes on the external system's behalf — they are shown so an integrator understands what happens behind each Platform endpoint, not because the external system calls them directly. Steps where Sumsub/Fireblocks call **into** the Platform are webhooks; the external system does not need to do anything for those except optionally poll the Platform's own "recent events" endpoints to observe them.

All Platform endpoints accept an optional `env` field/query param (`"sandbox"` | `"production"`) to select which Sumsub credential set to sign with; omit it to use the configured default.

---

## Scenario 1: Sumsub & Fireblocks Authentication

**Purpose**: establish how every other scenario in this document is authenticated, in both directions — the Platform signing outbound calls to Sumsub/Fireblocks, and Sumsub/Fireblocks signing their inbound webhook calls to the Platform.

An external system never needs to implement Sumsub's HMAC signing or Fireblocks' JWT signing itself — the Platform performs all signing internally. This scenario documents the mechanism for transparency and troubleshooting.

### 1.1 Platform → Sumsub (outbound REST calls)

Every Sumsub API call is signed with HMAC-SHA256 over `timestamp + method + path + body`:

```
1. Platform composes the request (method, path, JSON body)
2. Platform → Sumsub: computes headers
     X-App-Token      : <SUMSUB_APP_TOKEN or _PRODUCTION>
     X-App-Access-Ts   : <unix timestamp, seconds>
     X-App-Access-Sig  : HMAC-SHA256(secretKey, ts + METHOD + path + bodyStr)
3. Platform → Sumsub: <METHOD> https://api.sumsub.com<path>
4. Sumsub validates the signature server-side and responds 2xx, or 401 app-token-signature-mismatch on failure
```

Implementation: `src/services/sumsub-client.js` (`sign()`, `sumsubGet/Post/Patch/Delete`). Special case: query-string values containing `( ) ! * '` (e.g. KYC Level names) must be percent-encoded via `strictEncode()` rather than the native `encodeURIComponent`, or the signature will not match Sumsub's server-side normalization.

### 1.2 Platform → Fireblocks (outbound REST calls)

Every Fireblocks API call carries a short-lived RS256 JWT:

```
1. Platform composes the request path and body
2. Platform builds a JWT (30s TTL):
     header  : { alg: "RS256", typ: "JWT" }
     payload : { uri, nonce: <uuid>, iat: <now>, exp: <now+30>,
                 sub: <FIREBLOCKS_API_KEY>, bodyHash: sha256(bodyStr) }
     signature: RSA-SHA256(auth/fireblocks_secret.key, header.payload)
3. Platform → Fireblocks: <METHOD> https://api.fireblocks.io<path>
     Header X-API-Key     : <FIREBLOCKS_API_KEY>
     Header Authorization : Bearer <jwt>
4. Fireblocks validates the JWT signature and nonce/expiry, responds 2xx or 401/403
```

Implementation: `src/services/fireblocks-client.js` (`makeJwt()`, `fbGet/fbPost`). The JWT is never cached or reused across requests.

### 1.3 Sumsub → Platform (inbound webhook signature verification)

```
1. Sumsub → Platform: POST /api/tr/webhook
     Header x-payload-digest: HMAC-SHA256(WEBHOOK_SECRET, rawBody) as hex
     Body: raw JSON event payload
2. Platform recomputes HMAC-SHA256(WEBHOOK_SECRET, rawBody) and compares
3. Match      → Platform responds 200 immediately, then processes the event asynchronously
   Mismatch   → Platform responds 403 { error: "Invalid signature" }
```

Implementation: `src/webhooks/sumsub-signature.js`. `WEBHOOK_SECRET` is configured once in the Sumsub Dashboard's Webhooks page and in the Platform's `.env`.

### 1.4 Fireblocks → Platform (inbound webhook signature verification)

```
1. Fireblocks → Platform: POST /api/fireblocks/webhook
     Header fireblocks-signature: Base64-encoded RSA-SHA512 signature over the raw body
2. Platform verifies: crypto.createVerify('RSA-SHA512').verify(FIREBLOCKS_PUBLIC_KEY, signature, 'base64')
3. Match      → Platform responds 200 immediately, then processes the event asynchronously
   Mismatch   → Platform logs a warning and drops the event (no response body change; already returned 200)
```

Implementation: `src/webhooks/fireblocks-signature.js`. Sandbox and production Fireblocks environments use **different** public keys — the sandbox key is built into `src/config.js`; the production key must be set via `FIREBLOCKS_PUBLIC_KEY`.

### 1.5 Generic authenticated proxy (for ad hoc Sumsub calls)

An external system that needs to call a Sumsub endpoint not otherwise exposed by this Platform can use the generic signed proxy instead of implementing Sumsub's HMAC signing itself:

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/tr/proxy` | Body: `{ method, path, body, env }`. Platform signs and forwards to `https://api.sumsub.com<path>`, returns Sumsub's raw response |

```
External System → Platform : POST /api/tr/proxy { method: "GET", path: "/resources/kyt/txns/list?limit=5", env: "sandbox" }
Platform        → Sumsub   : GET /resources/kyt/txns/list?limit=5   (signed per 1.1)
Sumsub          → Platform : 200 { ... }
Platform        → External System : 200 { success: true, data: { ... } }
```

There is no equivalent generic proxy for Fireblocks; Fireblocks calls are limited to the specific operations in Scenarios 3–4 (freeze/unfreeze, vault address lookup).

---

## Scenario 2: Sumsub Whitelist Address Addition

**Purpose**: register wallet addresses in Sumsub's Wallet Address Book and link them to a specific Applicant, so that future Travel Rule data exchanges involving those addresses can be automatically validated by Sumsub without a manual SDK step.

**Prerequisites** (configured on Sumsub's side, not by this Platform):
- The Sumsub account must be registered as a VASP.
- After linking, **Dashboard → Transactions and Travel Rule → Travel Rule Settings → Automated Wallet Ownership and Applicant Data Confirmation** must be set to *Automated validation*.

### 2.1 Bulk import wallet addresses

```
External System → Platform : POST /api/wallet/import
                              { entries: [{ walletAddress | walletAddressHash, asset, chain }, ...], env }
Platform        → Sumsub   : POST /resources/kyt/walletAddress/import   (signed per 1.1, body = entries array)
Sumsub          → Platform : 200 { ... import result ... }
Platform        → External System : 200 { success: true, data: { ... } }
```

- Max 10,000 entries per batch (Sumsub-enforced; the Platform rejects larger batches locally before calling Sumsub).
- An entry may provide `walletAddress` (plaintext), `walletAddressHash` (pre-hashed for privacy), or both (Sumsub cross-checks the hash).

**Optional pre-step** — computing the hash locally without calling Sumsub, e.g. to submit `walletAddressHash` instead of a plaintext address:

```
External System → Platform : POST /api/wallet/hash { walletAddress: "0xAbc..." }
Platform        → External System : 200 { success: true, data: { walletAddress, walletAddressHash } }
```
(`walletAddressHash = base64(sha256(walletAddress))`; this step never calls Sumsub.)

### 2.2 Link a wallet address to an existing Applicant

```
External System → Platform : POST /api/wallet/applicants/{applicantId}/link
                              { externalId, data: { cryptoChain, currencyCode, accountIdentifier | accountIdentifierHash, memo? }, institutionInfo?, env }
Platform        → Sumsub   : POST /resources/applicants/{applicantId}/payments   (signed per 1.1)
Sumsub          → Platform : 200 { ... payment/link result ... }
Platform        → External System : 200 { success: true, data: { ... } }
```

The Applicant referenced by `applicantId` must already exist (see Scenario 3, step 3.1, for how one is created/looked up). `data.type` defaults to `"cryptoWallet"` if not supplied.

---

## Scenario 3: Outbound Travel Rule

**Purpose**: when a customer withdraws crypto from the platform (an outbound Fireblocks transaction), submit the required Travel Rule (FATF R.16) originator/beneficiary information to Sumsub — either fully automatically (if the counterparty is already known) or via a WebSDK confirmation link (first time dealing with that counterparty).

### 3.0 Trigger: Fireblocks transaction webhook

```
Fireblocks → Platform : POST /api/fireblocks/webhook
                         { eventType: "transaction.created" | type: "TRANSACTION_CREATED", data: {...}, resourceId }
                         Header fireblocks-signature: <verified per Scenario 1.4>
Platform   → Fireblocks: 200 (returned immediately, before any processing below)
```

An external system does not call this endpoint directly in production — Fireblocks calls it. For manual testing without a real Fireblocks transaction, an external system may instead call:

```
External System → Platform : POST /api/fireblocks/test/outbound
                              { userId, fromWallet, toWallet, amount, asset, cryptoChain?, email?, name?, txnId?, env? }
Platform         → External System : 200 { success: true, result: {...}, redirectUrl }
```
This drives the exact same internal logic as a real webhook (steps 3.1 onward), skipping only signature verification.

### 3.1 Sender Applicant check/create (shared by both branches)

```
Platform → Sumsub : GET /resources/applicants/-;externalUserId=<userId>/one
Sumsub   → Platform: 200 { id, type, info, ... }               [Applicant already exists → reuse]
                    | 404                                       [Applicant does not exist]
Platform → Sumsub : POST /resources/applicants?levelName=<KYC_LEVEL_INDIVIDUAL|KYC_LEVEL_COMPANY>
                    { externalUserId, type?, info? }
Sumsub   → Platform: 200 { id, type, info, ... }                [Applicant created]
```

An external system that wants to pre-provision this Applicant explicitly (e.g. to run KYC/KYB ahead of the first withdrawal) may call:

```
External System → Platform : POST /api/tr/kyc/access-token
                              { userId, applicantType, applicantInfo?, ttlInSecs?, env? }
Platform         → Sumsub   : (find-or-create Applicant, as above) then
                               POST /resources/accessTokens/sdk { userId, levelName, ttlInSecs }
Platform         → External System : 200 { success: true, data: { created, applicantId, levelName, token, userId } }
```

### 3.2 Branch decision: known counterparty profile?

```
Platform (internal): SELECT * FROM travel_rule_counterparty_profiles
                      WHERE applicant_id = <senderApplicantId> AND counterparty_wallet_address = <toWallet> AND env = <env>
```
This is a local database lookup, not a Sumsub call. A row exists only if this exact sender/counterparty pair has completed the Branch B (WebSDK) flow at least once before and Sumsub approved it (see 3.4).

### 3.3 Branch A — fully automated (profile found)

```
Platform → Sumsub : POST /resources/applicants/{senderApplicantId}/kyt/txns/-/data
                     {
                       txnId, type: "travelRule",
                       applicant:    { type, firstName/lastName | companyName, paymentMethod: { type: "crypto", accountId: fromWallet } },
                       counterparty: { type, firstName/lastName | companyName, paymentMethod: { type: "crypto", accountId: toWallet },
                                       institutionInfo?: { internalId: <counterparty VASP id> } },
                       info: { direction: "out", amount, currencyCode, currencyType: "crypto", cryptoParams: { cryptoChain } },
                       txnDate
                     }
Sumsub   → Platform: 200 { id | txnId, ... }        [Travel Rule record created, no user interaction required]
```
The transaction is now compliance-complete on the Sumsub side. See Scenario 3.5 for the subsequent on-chain hash sync-back.

### 3.4 Branch B — WebSDK collection (no known profile)

```
Platform → Sumsub : POST /resources/tr/sdk/init
                     { userId, ttlInSecs, levelName,
                       txnInfo: { applicantWalletAddress: fromWallet, counterpartyWalletAddress: toWallet,
                                  amount, currencyCode, direction: "out", txnId, cryptoChain?, vasp? } }
Sumsub   → Platform: 200 { token }
Platform  (internal): sends an email to the customer containing a link to the Platform's own WebSDK confirmation page,
                       embedding the returned `token`
```
An external system that wants to trigger this branch directly (bypassing the Fireblocks webhook, e.g. for a manual/back-office flow) can call:

```
External System → Platform : POST /api/tr/init/out
                              { userId, applicantId?, applicantWalletAddress, counterpartyWalletAddress,
                                amount, currencyCode, cryptoChain?, txnId?, email?, name?, env? }
Platform         → External System : 200 { success: true, data: { token, _applicant, _emailSent, _sdkUrl } }
```

After the customer completes the WebSDK form, Sumsub pushes two webhooks back to the Platform (no external system action needed, shown here for completeness):

```
Sumsub → Platform : POST /api/tr/webhook { type: "applicantKytTxnCreated", applicantId, kytTxnId }
Sumsub → Platform : POST /api/tr/webhook { type: "applicantKytTxnApproved", applicantId, kytTxnId }
Platform → Sumsub : GET /resources/kyt/txns/{kytTxnId}                         [on approval, to fetch the full record]
Sumsub   → Platform: 200 { counterparty: { type, firstName/lastName|companyName, paymentMethod, institutionInfo } }
Platform (internal): INSERT/UPDATE travel_rule_counterparty_profiles (...)     [persists for next time → Branch A]
```

### 3.5 On-chain hash sync-back (both branches, after the transfer confirms)

```
Fireblocks → Platform : POST /api/fireblocks/webhook
                         { eventType: "transaction.status.updated", data: { status: "COMPLETED", txHash, ... }, resourceId }
Platform   → Sumsub    : PATCH /resources/kyt/txns/{kytTxnId}/data { txnHash }
Sumsub     → Platform  : 200 (or 404 — see note below)
```
> **Known limitation**: this PATCH call currently returns `404` for existing records on the sandbox account used during development, suspected to require a Sumsub-side feature toggle. If integrating against a new account, confirm this endpoint is enabled with Sumsub's customer success team before relying on it. If it is unavailable, the Travel Rule submission itself (3.3/3.4) is unaffected — only the hash sync-back is skipped, and can be applied manually via `POST /api/tr/proxy` (Scenario 1.5).

### Endpoint summary — Scenario 3

| Method | Endpoint | Called by | Description |
|--------|----------|-----------|-------------|
| POST | `/api/fireblocks/webhook` | Fireblocks | Real transaction-created / transaction-completed events |
| POST | `/api/fireblocks/test/outbound` | External system (test only) | Simulates an outbound transaction without a real Fireblocks event |
| POST | `/api/tr/kyc/access-token` | External system | Pre-provision / look up the sender Applicant |
| POST | `/api/tr/init/out` | External system | Manually trigger Branch B (WebSDK) SDK token generation |
| POST | `/api/tr/webhook` | Sumsub | `applicantKytTxnCreated` / `applicantKytTxnApproved` / `applicantKytTxnRejected` |
| POST | `/api/tr/proxy` | External system | Manual PATCH hash sync-back if automatic sync fails |
| GET | `/api/tr/applicants` | External system | List Applicants already approved and persisted |

---

## Scenario 4: Inbound Travel Rule

**Purpose**: when this platform receives an on-chain deposit (an inbound Fireblocks transaction) without an accompanying Travel Rule data exchange from the originator's VASP, proactively request that data from Sumsub ("After Deposit" interception) and freeze the funds until compliance clears.

### 4.0 Trigger: Fireblocks transaction webhook

```
Fireblocks → Platform : POST /api/fireblocks/webhook
                         { eventType: "transaction.created", data: {...}, resourceId }
Platform   → Fireblocks: 200 (returned immediately)
```
Direction is detected from `data.source.type` (external: `UNKNOWN`/`ONE_TIME_ADDRESS`/`EXTERNAL_WALLET`) and `data.destination.type` (`VAULT_ACCOUNT`/`INTERNAL_WALLET`). For manual testing:

```
External System → Platform : POST /api/fireblocks/test/inbound
                              { userId, fromWallet, toWallet, amount, asset, cryptoChain?, email?, name?, txnId?, env? }
Platform         → External System : 200 { success: true, result: {...} }
```

### 4.1 Dedup check

```
Platform → Sumsub : GET /resources/kyt/txns/query/-;data.type=travelRule;data.info.direction=in;
                     data.info.paymentTxnId=<txnId>?order=-createdAt&limit=1
                     (or, if paymentTxnId is unavailable: filtered by both wallet addresses + amount±1 instead)
Sumsub   → Platform: 200 { list: { items: [...] } }
```
If a matching record is already found, the flow stops here (`trStatus = "existing"`, no freeze, no duplicate submission).

### 4.2 Submit the inbound Travel Rule request — direct API path

```
Platform → Sumsub : POST /resources/kyt/txns
                     { type: "travelRule",
                       info: { direction: "in", paymentTxnId: txnId, amount, currencyCode, cryptoChain? },
                       applicant:    { externalUserId: userId, paymentMethod: { type: "crypto", accountId: toWallet }, fullName? },
                       counterparty: { paymentMethod: { type: "crypto", accountId: fromWallet } } }
Sumsub   → Platform: 200 { id, status, applicantId }      [success]
                    | 404                                  [Travel Rule rule pack not enabled in Sumsub Dashboard → fall back to 4.3]
```

### 4.3 Fallback — WebSDK path (only on 404 above)

```
Platform → Sumsub : GET /resources/applicants/-;externalUserId=<userId>/one   (or POST .../applicants to create)
Platform → Sumsub : POST /resources/tr/sdk/init
                     { userId, ttlInSecs, levelName,
                       txnInfo: { direction: "in", paymentTxnId: txnId,
                                  applicantWalletAddress: toWallet, counterpartyWalletAddress: fromWallet,
                                  amount, currencyCode, cryptoChain? } }
Sumsub   → Platform: 200 { token }
```
An external system can trigger this path directly instead of waiting for a Fireblocks webhook:
```
External System → Platform : POST /api/tr/init/in { userId, beneficiaryTxnId, levelName?, ttlInSecs?, env? }
Platform         → External System : 200 { success: true, data: { token } }
```

### 4.4 Freeze the inbound transaction

```
Platform → Fireblocks : POST /v1/transactions/{txId}/freeze     (signed per Scenario 1.2)
Fireblocks → Platform : 200 { ... }
```
Only triggered when 4.2 or 4.3 succeeded (`trStatus` is `created` or `sdk_created`). Fireblocks' freeze endpoint only supports inbound transactions — calling it on an outbound one returns `HTTP 400 code:1434`, which is expected and never happens in this flow.

If the Platform restarts between freezing and Sumsub's approval webhook (4.5), the in-memory freeze mapping is lost. An external system (or ops tooling) can restore it manually:
```
External System → Platform : POST /api/fireblocks/freeze/register { fbTxnId, kytTxnId?, applicantId? }
Platform         → External System : 200 { success: true, entry, registeredKeys }
```

### 4.5 Compliance decision → unfreeze or hold

```
Sumsub → Platform : POST /api/tr/webhook { type: "applicantKytTxnApproved",  applicantId, kytTxnId }
Platform → Fireblocks : POST /v1/transactions/{txId}/unfreeze     (signed per Scenario 1.2)
Fireblocks → Platform : 200 { ... }
```
or
```
Sumsub → Platform : POST /api/tr/webhook { type: "applicantKytTxnRejected", applicantId, kytTxnId }
Platform (internal): transaction remains frozen, flagged for manual compliance review — no Fireblocks call is made
```

### Endpoint summary — Scenario 4

| Method | Endpoint | Called by | Description |
|--------|----------|-----------|-------------|
| POST | `/api/fireblocks/webhook` | Fireblocks | Real inbound transaction-created event |
| POST | `/api/fireblocks/test/inbound` | External system (test only) | Simulates an inbound transaction |
| POST | `/api/tr/init/in` | External system | Manually trigger the WebSDK fallback path |
| POST | `/api/tr/webhook` | Sumsub | `applicantKytTxnApproved` / `applicantKytTxnRejected` |
| POST | `/api/fireblocks/freeze/register` | External system (ops) | Restore a lost in-memory freeze mapping after a restart |
| GET | `/api/fireblocks/webhook/recent` | External system | Poll recent freeze/unfreeze events |

---

*End of document — see `INTEGRATION_GUIDE.md` for full module-by-module reference and `PRD.md` for functional requirements.*
