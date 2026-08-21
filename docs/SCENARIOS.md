# Integration Scenarios

**Project**: Fireblocks × Sumsub Travel Rule Compliance Integration Platform
**Audience**: external systems integrating with this platform over HTTP — this document does **not** cover the local `public/*.html` demo/test pages, only wire-level API and webhook calls
**Version**: v2.5
**Last Updated**: 2026-08-19 (re-verified end-to-end against code baseline `f214a4b`)

> **v2.5 revision summary** — this document had drifted substantially from the implementation.
> Corrections that materially change how the flows behave:
>
> 1. **Scenario 4: the freeze now happens *before* TR submission, not after** (§4.4 → §4.5/4.6).
>    The old ordering contained a race that could leave a deposit frozen permanently. The freeze is
>    also no longer conditional on submission succeeding.
> 2. **Scenario 3.8 / 4.5: the "PATCH returns 404" known limitation was a misdiagnosis and no longer
>    exists.** Both the path and the field name were wrong (`.../data` + `{txnHash}` instead of
>    `.../data/info` + `{paymentTxnId}`); fixed 2026-08-08. No Sumsub-side feature toggle is or was
>    required.
> 3. **Scenario 4.5: the inbound submit endpoint was wrong** (`POST /resources/kyt/txns` instead of
>    `POST /resources/applicants/{applicantId}/kyt/txns/-/data`), and the "404 = rule pack not enabled"
>    explanation for the WebSDK fallback was likewise a misdiagnosis.
> 4. **New flows documented**: counterparty precheck (§4.1), company-client/directory matching
>    (§4.2, §3.2), internal-transfer skip (§3.1), on-hold remediation covering any hold reason,
>    not just Unhosted Wallet (§3.7), completion notification email (§3.8).
>
> See `docs/COMPLIANCE_REVIEW.md` for the review that produced these corrections.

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
     (constant-time comparison via crypto.timingSafeEqual)
3. Match           → Platform responds 200 immediately, then processes the event asynchronously
   Mismatch        → Platform responds 403 { error: "Invalid signature" }
   Header missing  → Platform responds 403 { error: "Missing signature" }
```

Multi-tenant credential selection: when the payload carries `clientId` and a `sandboxMode` boolean,
the Platform resolves exactly one credential by `(clientId, sandboxMode→env)` and verifies against
that credential's `webhookSecret`. Otherwise it falls back to verifying against the globally
configured `WEBHOOK_SECRET` / `WEBHOOK_SECRET_PRODUCTION`.

> **⚠️ Security fix, 2026-08-19**: step 3's "header missing → 403" case did **not** hold before this
> date. `verifySumsubSignature()` returned `true` when the `x-payload-digest` header was absent, and
> the caller skipped the whole check when it was empty — so a request that simply **omitted** the
> header bypassed verification entirely. Since `/api/tr/webhook` is intentionally login-exempt
> (webhooks authenticate by signature, not session), signature verification was this endpoint's only
> authentication, and it could be switched off by leaving out a header. A forged
> `applicantKytTxnApproved` could therefore trigger the automatic **unfreezing** of a deposit that had
> not cleared compliance. See `COMPLIANCE_REVIEW.md` C-01.
>
> If **neither** global secret is configured, the Platform still passes requests through (preserving
> local-development convenience) but logs a prominent warning. Production must configure
> `WEBHOOK_SECRET`.

Implementation: `src/webhooks/sumsub-signature.js`. `WEBHOOK_SECRET` is configured once in the Sumsub Dashboard's Webhooks page and in the Platform's `.env`.

### 1.4 Fireblocks → Platform (inbound webhook signature verification)

```
1. Fireblocks → Platform: POST /api/fireblocks/webhook
     Header fireblocks-signature: Base64-encoded RSA-SHA512 signature over the raw body
2. Platform verifies: crypto.createVerify('RSA-SHA512').verify(FIREBLOCKS_PUBLIC_KEY, signature, 'base64')
3. Match      → Platform responds 200 immediately, then processes the event asynchronously
   Mismatch   → Platform logs a warning and drops the event (no response body change; already returned 200)
```

**Enforcement is strict by default.** The Platform resolves the event's Sumsub credential (via the
`workspaceId` → credential binding), then:

- an **active sandbox** credential positively resolves → lenient: the signature is verified when
  present, and a missing one is treated as test mode and processed
- **anything else** → strict: a valid signature is **mandatory**; missing or invalid is logged and
  the event dropped

"Anything else" deliberately includes every case where the environment cannot be confirmed: no
`workspaceId` in the payload, an unbound workspace, a deactivated bound credential, or an
unavailable database.

> **⚠️ Security fix, 2026-08-19**: the test used to be the inverse — strict **only** when the
> resolved env was `production`, lenient otherwise. Because `envName` falls back to
> `config.sumsub.defaultEnv` (which defaults to `'sandbox'`) whenever resolution fails, and
> `workspaceId` is a **caller-supplied payload field**, an attacker could simply omit `workspaceId`
> to land in the lenient branch and **bypass signature verification entirely** — then post a forged
> `transaction.created` to trigger real TR submission, freezes and emails. The same fallback also
> silently downgraded a genuine workspace whose bound production credential had been deactivated.
> See `COMPLIANCE_REVIEW.md` C-02.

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

An external system does not call this endpoint directly in production — Fireblocks calls it. To
exercise this flow without a real Fireblocks transaction, either have Fireblocks redeliver a webhook
(keeps the full signature path), or use `POST /api/tr/direct-submit` (see the endpoint summary) for a
manual submission.

The Platform then evaluates two short-circuit conditions before the main flow:

### 3.1 Short-circuit: internal transfer under the same client

```
Platform (internal): if data.source.type == 'VAULT_ACCOUNT' && data.destination.type == 'VAULT_ACCOUNT'
                       and both resolve (by workspaceId + vaultAccountId/address) to the SAME
                       registered company client
                     → skip Travel Rule entirely, record and stop
```

The transfer is the client's own internal fund movement, not a transfer between two distinct legal
entities, so it is outside Travel Rule's scope — submitting it would produce a meaningless
self-verification request and could be rejected by Sumsub for sender == beneficiary. A row is still
written to `travel_rule_fireblocks_transactions` with `action='internal_transfer_no_tr'` for
traceability. Nothing is frozen (this is an outbound path in any case).

### 3.2 Short-circuit: registered company client automation (Scenario "company → company")

```
Platform (internal): match a registered company client by (workspaceId, sourceVaultAccountId)
                     first, falling back to (workspaceId, fromWallet)
```

On a match this module takes **full ownership** of the transaction and steps 3.3–3.6 below do not
run. The gate for what happens next is **whether the client already has a `sumsub_applicant_id`**
(written the moment client registration succeeds) — **not** the client's KYB review outcome:

| Condition | Behaviour |
|-----------|-----------|
| Has `sumsub_applicant_id`, beneficiary profile known | Fully automated submission (same call shape as §3.5) |
| Has `sumsub_applicant_id`, no beneficiary profile | WebSDK fallback (same as §3.6), link emailed to the client's configured `notify_email` |
| No `sumsub_applicant_id` yet (client registration itself hasn't completed) | Recorded as `matched_no_applicant`; nothing submitted, nothing frozen, no error — retried on the next transaction |

> **⚠️ Corrected in v2.5**: this table previously gated the two live paths on "KYB approved" and
> recorded the fallback case as `matched_kyb_pending`. The code comment in
> `company-outbound-service.js` states this directly: *"KYB review outcome is no longer a
> precondition gate for outbound automation … `kyb_status` now only surfaces review progress on the
> Company Client Management list, no longer gating this module's automation flow"* (adjustment
> confirmed by the user). Once the client has an `applicantId`, submission proceeds regardless of
> whether KYB is `approved`, `pending`, or `rejected`. **This does not apply to inbound** — §4.2's
> identity-reuse gate still requires `kyb_status === 'approved'`, unchanged.

On **no** match the flow falls through to §3.3 unchanged. Registration and monitoring endpoints live
under `/api/company-clients` (see the endpoint summary).

### 3.3 Sender Applicant check/create (shared by both branches)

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

### 3.4 Branch decision: known counterparty profile?

```
Platform (internal): SELECT * FROM travel_rule_counterparty_directory
                      WHERE applicant_id = <senderApplicantId>
                        AND wallet_address = <toWallet>
                        AND env = <env>
                        AND source = 'sumsub_verified'
```
A local database lookup, not a Sumsub call. A row exists only if this exact sender/counterparty pair
has completed the Branch B (WebSDK) flow at least once before and Sumsub approved it (see §3.6).

> **Changed in v2.5**: this used to read a separate `travel_rule_counterparty_profiles` table. That
> read path is now merged into `travel_rule_counterparty_directory`, but the lookup deliberately
> filters on **`source = 'sumsub_verified'`** — it will only ever trust profiles captured from a
> Sumsub-approved Travel Rule record. Manually maintained address-book entries in the same table
> (used to auto-fill forms, see §4.2) are **excluded** from this automated compliance decision. This
> generic branch covers withdrawals from every unregistered client, a far larger risk surface than
> §3.2's "registered company clients only", so admitting unverified manual data here would require its
> own separate risk sign-off.

### 3.5 Branch A — fully automated (profile found)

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
The transaction is now compliance-complete on the Sumsub side. See §3.8 for the subsequent on-chain hash sync-back.

### 3.6 Branch B — WebSDK collection (no known profile)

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
Platform (internal): INSERT/UPDATE travel_rule_counterparty_directory (source='sumsub_verified')
                                                                               [persists for next time → Branch A]
```

Capture depends on **both** webhooks arriving in order. If `applicantKytTxnCreated` is never pushed,
or arrives out of order, the profile is simply not captured — this transaction's own Travel Rule
submission is unaffected, only the next withdrawal to the same counterparty falls back to Branch B
again instead of hitting Branch A.

### 3.7 On-hold remediation (any hold reason, both branches)

Submission (§3.2's automation, §3.5's Branch A, and the Branch B WebSDK completion in §3.6) never
inspects Sumsub's response `status` — any `2xx` counts as a successful submission whether Sumsub
returns `created` or `onHold`. Whether a transaction actually landed on hold is only known once
Sumsub pushes a separate webhook, handled as follows.

```
Sumsub   → Platform : POST /api/tr/webhook { type: "applicantKytOnHold", applicantId, kytTxnId }
Platform → Sumsub   : GET /resources/kyt/txns/{kytTxnId}/one
```

**Scope**: not limited to the Unhosted Wallet case. Any on-hold event for `direction=out` or
`direction=in` is handled, provided a notification recipient can be resolved (below) and — for
inbound — this isn't a counterparty-initiated precheck already handled separately by §4.1 (checked by
whether the `kytTxnId` exists in `travel_rule_incoming_requests`).

**Link generation — two tiers, tried in order**:

```
1. Platform → Sumsub : GET /resources/applicantActions/{actionId}/one
                        (actionId read from record.scoringResult.applicantActions[0])
   Sumsub   → Platform : 200 { review: { levelName, reviewStatus } }
   Platform → Sumsub   : POST /resources/sdkIntegrations/levels/{levelName}/websdkLink
   Sumsub   → Platform : 200 { url }
```

Used when a pending `applicantAction` exists — the official Unhosted Wallet ownership-verification
flow. No link is generated if the action is already `reviewStatus=completed` (the wallet was verified
previously; Sumsub caches the result).

```
2. Platform → Sumsub : POST /resources/tr/sdk/init   (the same endpoint Branch B / §4.6 use)
   Sumsub   → Platform : 200 { token }
```

Used when no pending `applicantAction` is found — the hold is for some other reason (e.g. Sumsub
wants the sender to reconfirm or supply additional information) — and generates a generic
confirmation link rather than an ownership-verification-specific one.

**Recipient resolution**, tried in order, first match wins:

1. §3.2's automation event record → the matched company client's `notify_email`
2. The generic transaction record (`travel_rule_fireblocks_transactions`, looked up by `tr_txn_id`) →
   its `user_email`
3. The KYT record's `externalUserId`, reverse-looked-up against registered company clients →
   `notify_email` — covers submissions made through `/api/tr/direct-submit` or any other entry point
   not captured by paths 1–2

If none of the three resolves an address, the notification is skipped (logged, not alerted) — the
Travel Rule record itself is unaffected, but no link/email goes out automatically for that
transaction; compliance staff can still generate and send one manually from the Travel Rule page.
**This is the one gap in an otherwise-automatic flow**: it depends on the transaction being
traceable to a registered company client or an `user_email` persisted at submission time, and is most
likely to bite a dynamically-created (non-company-client) sender if that persistence write failed or
the database was unavailable at submission time.

Whichever link is generated is emailed automatically — no manual step needed for the common case.
De-duplication uses two layers: an in-process set (cleared on restart) and a persisted check against
`travel_rule_status_events` for an existing `websdk_link` row for the same `kytTxnId` (survives
restarts, and also recognizes a link generated manually). A failed email send is caught and recorded
with `emailSent=false` plus the error rather than retried automatically — the generated link remains
available in the status-history record for manual resend.

Verification concludes through the normal `applicantKytTxnApproved` / `applicantKytTxnRejected`
webhooks (§4.9 describes the same handlers); when a §3.2 automation event is involved, its monitoring
outcome is also advanced to `on_hold`.

### 3.8 On-chain hash sync-back (all branches, after the transfer confirms)

```
Fireblocks → Platform : POST /api/fireblocks/webhook
                         { eventType: "transaction.status.updated", data: { status: "COMPLETED", txHash, ... }, resourceId }
Platform   → Sumsub    : PATCH /resources/kyt/txns/{kytTxnId}/data/info { paymentTxnId: <txHash> }
Sumsub     → Platform  : 200
Platform (internal)    : sends the "Outbound Travel Rule completed" notification email
```

The sync-back fires only once **both** async conditions are satisfied, tracked in
`travel_rule_hash_sync_pending` (keyed by `fb_txn_id`):

1. the Sumsub `kytTxnId` is known — immediately for Branch A, or after `applicantKytTxnCreated` for Branch B
2. the on-chain `txHash` is known — after Fireblocks' `transaction.status.updated (COMPLETED)`

Whichever arrives second triggers the call. On success the row is deleted.

> **✅ The old "returns 404 / needs a Sumsub feature toggle" limitation was a misdiagnosis and no
> longer applies.** The previous implementation called `PATCH /resources/kyt/txns/{id}/data` with body
> `{ txnHash }` — **both the path and the field name were wrong**. The official field is
> `info.paymentTxnId` (the same field used when creating the record in §3.5), and the endpoint is
> `PATCH .../data/info`. Corrected 2026-08-08; no account-side enablement is or ever was required.
> This matches the manual backfill endpoint `PATCH /api/tr/txns/:txnId/hash`, which had always worked.

**On failure** (any error, not just 404):

```
Platform (internal): UPDATE travel_rule_hash_sync_pending
                       SET status='failed', last_error=<detail>   -- row is KEPT, not deleted
```

- **No automatic retry** — nothing re-reads `status='failed'` rows; recovery is manual
- The Travel Rule record itself is unaffected (already submitted/approved)
- **⚠️ The completion notification email is also suppressed** — it is issued inside the same
  try-block, after the PATCH, so a sync failure silently skips it. The only signal is the `failed`
  row plus a `console.warn`; compliance operations receive no notification
- Manual recovery: `PATCH /api/tr/txns/{txnId}/hash { txnHash, env? }`

### Endpoint summary — Scenario 3

| Method | Endpoint | Called by | Description |
|--------|----------|-----------|-------------|
| POST | `/api/fireblocks/webhook` | Fireblocks | Real transaction-created / transaction-completed events |
| POST | `/api/tr/kyc/access-token` | External system | Pre-provision / look up the sender Applicant (§3.3) |
| POST | `/api/tr/init/out` | External system | Manually trigger Branch B (WebSDK) SDK token generation (§3.6) |
| POST | `/api/tr/direct-submit` | External system | Manual outbound submission without a pre-created Applicant (`levelName` required) |
| GET | `/api/tr/direct-submit/history` | External system | Past manual outbound submissions |
| POST | `/api/tr/webhook` | Sumsub | `applicantKytTxnCreated` / `Approved` / `Rejected` / `OnHold` (§3.7) |
| PATCH | `/api/tr/txns/{txnId}/hash` | External system (ops) | Manual on-chain hash backfill when §3.8 sync failed |
| POST | `/api/tr/txns/{txnId}/websdk-link` | External system | Generate a WebSDK verification link (Unhosted Wallet, §3.7) |
| GET | `/api/tr/applicants` | External system | List Applicants already approved and persisted |
| POST | `/api/company-clients` | External system | Register a company client for the §3.2 automation |
| POST | `/api/company-clients/import` | External system | Import an already KYB-approved Sumsub applicant as a company client |
| POST | `/api/company-clients/{id}/vaults` | External system | Bind a Fireblocks Vault/address to a registered client (§3.2 matching) |
| GET | `/api/company-clients/automation-events` | External system | Monitor §3.2 automation outcomes |

---

## Scenario 4: Inbound Travel Rule

**Purpose**: when this platform receives an on-chain deposit (an inbound Fireblocks transaction), establish whether the originator's VASP has supplied Travel Rule data — and if not, proactively request it from Sumsub ("After Deposit" interception) while **freezing the funds until compliance clears**.

> **⚠️ Ordering changed in v2.5 — the freeze now happens BEFORE submission.** Through v2.4 this
> document (and the implementation) placed the freeze *after* the Travel Rule submission. That
> ordering contained a race that was reproduced in practice: Sumsub can finish reviewing and push
> `applicantKytTxnApproved` back almost instantly after receiving a submission (common in sandbox, or
> with an auto-review rule). If that webhook beat the Platform's own freeze call, the unfreeze handler
> found nothing registered yet, logged "no matching freeze record, no action needed", and moved on —
> the freeze then took effect moments later with no remaining event to trigger an unfreeze, **leaving
> the deposit frozen permanently**. The freeze is now performed ahead of any call that could trigger a
> Sumsub webhook. See §4.4.

### 4.0 Trigger: Fireblocks transaction webhook

```
Fireblocks → Platform : POST /api/fireblocks/webhook
                         { eventType: "transaction.created", data: {...}, resourceId }
                         Header fireblocks-signature: <verified per Scenario 1.4>
Platform   → Fireblocks: 200 (returned immediately)
```
Direction is detected from `data.source.type` (external: `UNKNOWN`/`ONE_TIME_ADDRESS`/`EXTERNAL_WALLET`) and `data.destination.type` (`VAULT_ACCOUNT`/`INTERNAL_WALLET`). An external system does not call
this endpoint directly in production — Fireblocks calls it. For a manual inbound submission without a
real Fireblocks transaction, use `POST /api/tr/txns/inbound` (§4.5).

### 4.1 Counterparty precheck match (Incoming Transfer Request)

Before anything else, the Platform checks whether the originator's VASP already opened a Travel Rule
data exchange over the Sumsub network **before** sending the funds — the official "Incoming Transfer
Request" flow, in which the Platform confirms wallet ownership and Sumsub then cross-checks the data.

```
Platform (internal): SELECT * FROM travel_rule_incoming_requests
                      WHERE origin_wallet = <fromWallet> AND destination_wallet = <toWallet>
```

| Match result | Behaviour |
|--------------|-----------|
| `ownership_status='confirmed'` **and** `tr_status='approved'` | **Release — no freeze, no submission.** Compliance already completed before the funds arrived |
| Matched, but unconfirmed / rejected / still pending | The counterparty sent funds despite a check that had not passed — the "must not be credited" case. **Freeze immediately + set `compliance_flag`**, escalate for manual adjudication |
| No match | Fall through to §4.2 (the originator never opened a precheck) |

The precheck records themselves are created when Sumsub pushes `applicantKytTxnCreated` for a
transaction the Platform did **not** create itself, and are reviewed via:

```
External System → Platform : GET  /api/fireblocks/incoming-requests
External System → Platform : POST /api/fireblocks/incoming-requests/{kytTxnId}/ownership
                              { confirmed: true|false }
```

### 4.2 Identity enrichment: company client + counterparty directory

Two independent lookups improve the quality of the record submitted in §4.5. Neither is required for
the flow to proceed.

```
Platform (internal): find a registered company client by (workspaceId, destinationVaultAccountId)
                     then by (workspaceId, toWallet)
                     → if found AND kyb_status='approved', reuse its reviewed identity
                       (instead of generating an anonymous fb_<txnId> placeholder applicant)

Platform (internal): find a counterparty directory entry by fromWallet
                     → if found, attach the registered counterparty identity + VASP internalId
```

The company-client lookup is gated on KYB being approved (reusing an unreviewed identity would make
the §4.5 submission fail). The directory lookup is **not** gated on being linked to a company client —
the directory is itself the registry of known counterparty identities, so a wallet match suffices.

> Note the asymmetry with §3.4: manual directory entries are used here to **enrich** a record that is
> submitted for review either way, but are excluded from outbound Branch A's decision to **skip**
> review altogether.

### 4.3 Dedup check

```
Platform → Sumsub : GET /resources/kyt/txns/query/-;data.type=travelRule;data.info.direction=in;
                     data.info.paymentTxnId=<on-chain txHash>?order=-createdAt&limit=1
Sumsub   → Platform: 200 { list: { items: [...] } }
```

The dedup key is the **real on-chain hash** (`data.txHash` from the webhook) — the same value written
to `info.paymentTxnId` at submission time. It deliberately does **not** fall back to the Fireblocks
transaction ID: when the real hash is unavailable at submission time the `paymentTxnId` field is never
written at all, so querying by `fbTxnId` could never match anything.

When the hash is unavailable, the query degrades to requiring **all three** of originator wallet,
beneficiary wallet and amount (`amount ± 1` range). If any one is missing the result is conservatively
treated as "not found" — preferring a possible duplicate over a missed freeze.

If a record is found, the flow stops here (`trStatus = "existing"`, **no freeze**, no duplicate submission).

### 4.4 Freeze the inbound transaction — before submission

```
Platform → Fireblocks : POST /v1/transactions/{txId}/freeze     (signed per Scenario 1.2)
Fireblocks → Platform : 200 { ... }
Platform (internal)   : register freeze-store key 'fb:{fbTxnId}'
                        + INSERT travel_rule_inbound_freezes (best-effort, not awaited)
```

**Trigger condition**: the dedup check in §4.3 found nothing (`!existingIn.found`). It is
**not** conditional on §4.5/4.6 succeeding — that is the entire point of the reordering. The freeze
must be registered before any call that could cause Sumsub to push a webhook back.

`applicantId` / `kytTxnId` are not yet known at this moment and are registered as `null`, then filled
in by §4.7. Fireblocks' freeze endpoint only supports inbound transactions — calling it on an
outbound one returns `HTTP 400 code:1434`, which never happens in this flow.

Freeze state survives a Platform restart: `travel_rule_inbound_freezes` is reloaded into memory during
startup. The manual recovery endpoint remains available for the residual case where the database write
failed *and* the process restarted:

```
External System → Platform : POST /api/fireblocks/freeze/register { fbTxnId, kytTxnId?, applicantId? }
Platform         → External System : 200 { success: true, entry, registeredKeys }
```

### 4.5 Submit the inbound Travel Rule request — direct API path

```
Platform → Sumsub : (resolve or create the applicant — as company, see note)
Platform → Sumsub : POST /resources/applicants/{applicantId}/kyt/txns/-/data
                     { txnId, type: "travelRule",
                       applicant:    { type, ..., paymentMethod: { type: "crypto", accountId: toWallet } },
                       counterparty: { type, ..., paymentMethod: { type: "crypto", accountId: fromWallet },
                                       institutionInfo?: { internalId } },
                       info: { direction: "in", paymentTxnId: <txHash>, amount, currencyCode,
                               currencyType: "crypto", cryptoParams: { cryptoChain } },
                       txnDate }
Sumsub   → Platform: 2xx { id, status }        [success — status may be `created` or `onHold`]
```

Any 2xx counts as success, including `onHold` — that means "submitted, pending review", not failure.
`info.paymentTxnId` is mandatory for the After Deposit scenario, so a missing on-chain hash causes
this path to fail and fall through to §4.6.

Applicants resolved on this path are created as **company** type: a wallet address carries no identity
information, so the type cannot be inferred from Fireblocks data alone (decision recorded 2026-08-12).

> **Corrected in v2.5**: this step previously documented `POST /resources/kyt/txns` with a flat body,
> and attributed its `404` to "the Travel Rule rule pack is not enabled in the Sumsub Dashboard". Both
> were wrong. That bare endpoint/body shape had already been superseded on the outbound side; the
> correct call is the one above — the same Submit Transaction interface used by outbound Branch A.
> Verified against a real sandbox account; **no Sumsub-side enablement is required**.

An external system can drive this path directly (the manual "inbound check" Step B):

```
External System → Platform : POST /api/tr/txns/inbound
                              { txnId, applicantId?, beneficiary..., fromWallet, toWallet,
                                amount, currencyCode, cryptoChain?, paymentTxnId, env? }
External System → Platform : GET  /api/tr/txns/query-inbound?...   [read-only lookup, Step A]
External System → Platform : GET  /api/tr/txns/inbound/history     [past manual submissions]
```

### 4.6 Fallback — WebSDK path

```
Platform → Sumsub : GET /resources/applicants/-;externalUserId=<userId>/one   (or POST .../applicants to create)
Platform → Sumsub : POST /resources/tr/sdk/init
                     { userId, ttlInSecs, levelName,
                       txnInfo: { direction: "in", paymentTxnId: <txHash>,
                                  applicantWalletAddress: toWallet, counterpartyWalletAddress: fromWallet,
                                  amount, currencyCode, cryptoChain? } }
Sumsub   → Platform: 200 { token }
```

> **Corrected in v2.5**: the trigger is **any** HTTP-level failure of §4.5 — a missing on-chain hash,
> Sumsub-side validation failing because KYB has not passed, and so on. It is not limited to `404`,
> and the former "404 means the rule pack is disabled" explanation was a misdiagnosis (see §4.5).

An external system can trigger this path directly:
```
External System → Platform : POST /api/tr/init/in { userId, beneficiaryTxnId, levelName?, ttlInSecs?, env? }
Platform         → External System : 200 { success: true, data: { token } }
```

### 4.7 Backfill the freeze record

```
Platform (internal): freezeEntry.applicantId = <resolved applicantId>
                     freezeEntry.kytTxnId    = <returned kytTxnId, or null for the WebSDK path>
                     register additional freeze-store keys: kytTxnId, 'app:{applicantId}'
                     UPDATE travel_rule_inbound_freezes (best-effort)
```

Both values only become known once §4.5/4.6 has run. For the WebSDK path `kytTxnId` stays `null` here
and is bound later, when `applicantKytTxnCreated` arrives — at which point the Platform disambiguates
between multiple pending records under the same `applicantId` using the transaction's echoed external
`txnId`, so an approval never unfreezes the wrong deposit.

If no on-chain hash was available at submission time, a row is also registered in
`travel_rule_hash_sync_pending` so the hash is backfilled later by the same mechanism as §3.8
(shared by both directions since v2.5).

### 4.8 Notification

An email is sent **only** when this flow produced a real SDK link (`trStatus = 'sdk_created'`) — in
that case the link is the customer's only way to complete the Travel Rule.

When §4.5 succeeded directly (`trStatus = 'created'`) no email is sent: most such deposits never go
on hold and require nothing from the customer. If action does later become necessary, the on-hold
handler (§3.7) generates its own link and email. Recipient resolution prefers a matched company
client's `notify_email` (§4.2), otherwise the address derived from `customerRefId` or
`DEFAULT_NOTIFY_EMAIL`.

### 4.9 Compliance decision → unfreeze or hold

```
Sumsub → Platform : POST /api/tr/webhook { type: "applicantKytTxnApproved", applicantId, kytTxnId }
Platform → Fireblocks : POST /v1/transactions/{txId}/unfreeze     (signed per Scenario 1.2)
Fireblocks → Platform : 200 { ... }
```
or
```
Sumsub → Platform : POST /api/tr/webhook { type: "applicantKytTxnRejected" | "applicantKytOnHold"
                                            | "applicantKytTxnAwaitingUser", applicantId, kytTxnId }
Platform (internal): transaction remains frozen — no Fireblocks call is made
```

Matching priority when resolving which freeze record an event belongs to: `fb:{kytDataTxnId}` first
(most reliable), then the bound `kytTxnId`, and only last the `app:{applicantId}` fallback key, which
another deposit under the same applicant could have overwritten.

**Sub-status recording.** For inbound transactions the Platform additionally fetches
`GET /resources/kyt/txns/{id}/one` and records `travelRuleInfo.status` for the operations panel. These
are informational only — the fund outcome is already determined by the webhook type above:

| Sub-status | Meaning for the deposit |
|------------|-------------------------|
| `completed` | Creditable — already auto-unfrozen |
| `counterpartyMismatchedData` | Not creditable — investigate the discrepancy |
| `counterpartyVaspNotFound` | Not creditable — return the funds, notify the user |
| `counterpartyVaspNotReachable` | Not creditable — follow the rollback process |
| `awaitingCounterparty` | Hold — awaiting the counterparty's response |
| `counterpartyVaspGeneralDecline` | Not creditable — follow the compliance process |

The fetch runs only when the `kytTxnId` matches a freeze record this Platform is tracking, so no
wasted request is made for outbound or untracked transactions.

### Endpoint summary — Scenario 4

| Method | Endpoint | Called by | Description |
|--------|----------|-----------|-------------|
| POST | `/api/fireblocks/webhook` | Fireblocks | Real inbound transaction-created event |
| GET | `/api/fireblocks/incoming-requests` | External system | List counterparty-initiated precheck records (§4.1) |
| POST | `/api/fireblocks/incoming-requests/{kytTxnId}/ownership` | External system | Confirm/deny wallet ownership (§4.1) |
| GET | `/api/tr/txns/query-inbound` | External system | Flexible inbound lookup — manual check Step A |
| POST | `/api/tr/txns/inbound` | External system | Manually create an inbound TR record — manual check Step B (§4.5) |
| GET | `/api/tr/txns/inbound/history` | External system | Past manual inbound submissions |
| POST | `/api/tr/init/in` | External system | Manually trigger the WebSDK path (§4.6) |
| POST | `/api/tr/webhook` | Sumsub | `applicantKytTxnApproved` / `Rejected` / `OnHold` / `AwaitingUser` |
| POST | `/api/fireblocks/freeze/register` | External system (ops) | Restore a freeze mapping (§4.4) |
| POST | `/api/fireblocks/freeze` | External system (ops) | Manual freeze |
| POST | `/api/fireblocks/unfreeze` | External system (ops) | Manual unfreeze |
| GET | `/api/tr/txns/{txnId}/status-history` | External system | Full status history for one transaction |
| GET | `/api/fireblocks/webhook/recent` | External system | Poll recent freeze/unfreeze events |

---

*End of document — see `INTEGRATION_GUIDE.md` for full module-by-module reference and `PRD.md` for functional requirements.*
