# Compliance & Security Controls Review

**Project**: Fireblocks × Sumsub Travel Rule Compliance Integration Platform
**Review Date**: 2026-08-19
**Scope**: `src/`, `modules/src/`, `docker/` (database migrations and schema), `docs/`
**Baseline**: commit `f214a4b` (review start) → commit `834c480` (after this round's fixes landed)
**Reviewer**: Claude (AI code review); Countersigned by: Richie Ruan
**Purpose of this document**: to provide evidence for the company's code-level and compliance-level
review. This system acts as a Travel Rule (FATF R.16) compliance middleware between Fireblocks and
Sumsub; its core responsibility is to correctly trigger identity-information exchange on cross-VASP
asset transfers, hold funds frozen until the compliance check clears, and authenticate every event
that can trigger a compliance action. This report describes, for each control, **what was checked,
how it was verified, and what the result was** — rather than simply enumerating code defects.

---

## 1. Review Methodology

This review verified the system's compliance-relevant controls using the following methods:

1. **Full source walkthrough**: every file under `src/` (routes, services, middleware, webhook
   signature verification) and `modules/src/` (reusable business modules) was read in full, not
   sampled.
2. **Code-vs-documentation cross-check**: actual implementation was compared line-by-line against
   the behavior described in `docs/PRD.md`, `docs/SCENARIOS.md`, and related documents, to identify
   whether the documentation still accurately reflects real system behavior (see Section 9 —
   documentation accuracy is itself treated as a compliance-supporting control in this review).
3. **Static logic tracing**: for critical paths such as signature verification and the
   freeze/unfreeze coordination logic, every branch from input to outcome was traced to identify
   any "missing condition defaults to pass" (fail-open) pattern.
4. **Non-destructive runtime verification**: fixed logic was replayed against every decision branch
   using standalone assertion scripts (see the "Verification" subsection in each section), alongside
   start/stop comparison tests of the service. **No action with real production side effects was
   performed against live paths** — specifically:
   - No forged, unsigned request was sent to `/api/tr/webhook` or `/api/fireblocks/webhook` (doing
     so would trigger real Sumsub record creation, real Fireblocks freeze/unfreeze calls, and real
     emails)
   - Database-level checks (e.g. Workspace credential binding state) were read-only queries
5. **Fix-on-find**: issues identified during the review were assessed, fixed, and verified within
   the same review cycle rather than merely logged as backlog items. This report is the complete
   record of that process.

**Scope disclaimer**: this report is based on static code review and non-destructive verification.
It does not constitute a penetration test report and does not cover infrastructure-layer concerns
(cloud account permissions, network boundaries, container image scanning).

---

## 2. Executive Summary

| Control Domain | Finding |
|-----------------|---------|
| §3 Webhook Authenticity (authentication for compliance-triggering events) | ✅ Verified — 2 gaps found during review (C-01, C-02) were fixed and verified |
| §4 Fund-Freeze Integrity (the core Travel Rule mechanism) | ✅ Verified correct — includes re-confirmation of a prior fix (freeze-ordering race condition) |
| §5 Credential & Sensitive Data Protection | ✅ Verified — 1 redaction gap found during review (D-01) was fixed and verified |
| §6 Access Control & Accountability | ✅ Verified — 1 default-value risk (C-04) was assessed and accepted, with detective controls added |
| §7 Attack Surface Management | ✅ Reduced (C-03: two mock test endpoints with real side effects removed) |
| §8 Third-Party Dependency Security | ⚠️ Scanned — 1 high-severity dependency vulnerability identified, remediation plan assessed, upgrade scheduled (D-02) |
| §9 Documentation Accuracy (as a compliance-supporting control) | ✅ Cross-checked and synchronized — 2 drift items that would directly mislead compliance judgment were corrected |

**4 compliance control gaps were identified and remediated during this review** (C-01, C-02, C-03,
D-01), each with a code fix, non-destructive verification, and a committed change (commit `834c480`).
**4 lower-priority hardening items** (C-05, C-06, D-03, D-04) are carried forward in the risk register
(Section 10) for ongoing tracking and do not affect the current conclusion that the system's
compliance controls are operating effectively.

---

## 3. Webhook Authenticity (Compliance-Event Authentication Mechanism)

**Control objective**: the system's two core compliance actions — freezing/unfreezing a Fireblocks
transaction and advancing Travel Rule status — are both triggered by external systems (Sumsub,
Fireblocks) via webhook. Both endpoints must be reachable without login (an external system cannot
carry a browser session), so **signature verification is the sole authentication mechanism for
these two endpoints**. This control's objective is to confirm that verification cannot be bypassed
under any input condition.

### 3.1 Sumsub Webhook (`POST /api/tr/webhook`)

**Mechanism**: HMAC-SHA256 over the `x-payload-digest` header, keyed by `WEBHOOK_SECRET` as agreed
between the Sumsub Dashboard and this system's `.env`. Multi-tenant deployments resolve exactly one
credential's independent `webhookSecret` by `(clientId, sandboxMode→env)`.

**Review process**: traced `verifySumsubSignature()` in `src/webhooks/sumsub-signature.js` and the
caller's decision branches in `src/routes/tr-routes.js` line by line, to verify that "request missing
the signature header" and "request signature mismatch" were treated identically.

**Finding (fixed)**: two stacked pieces of logic meant that **a request with no signature header
was treated as verified**:

```js
// Before the fix
function verifySumsubSignature(rawBody, signature, secret) {
  if (!secret || !signature) return true;   // missing header -> treated as "verified"
}
// Caller:
if (uniqueSecrets.length && sig) { /* verify */ }
// When sig is empty, the whole check is skipped — no else branch — straight into business logic
```

Reproducible bypass: sending a forged `applicantKytTxnApproved` event to `/api/tr/webhook` without
an `x-payload-digest` header would be treated as legitimate by
`freeze-coordinator-service.js`, and if it matched an active freeze record, would call Fireblocks to
unfreeze it — **releasing inbound funds that had not cleared compliance**, directly defeating this
system's core compliance purpose.

**Fix**:
1. Distinguished "no secret configured" (nothing to verify against — returns `true`, with the caller
   deciding explicitly and logging it) from "secret configured but no signature header present"
   (treated as a failure, returns `false`)
2. Replaced the byte-wise short-circuit comparison `expected === signature` with
   `crypto.timingSafeEqual()`, a fixed-length constant-time comparison
3. Added the missing `else` branch on the caller side: when neither global secret is configured, the
   check is no longer silently skipped — a prominent warning is logged instead

**Verification** (standalone `node` assertion script, 6/6 passed):

```
PASS | Valid signature -> true
PASS | Wrong signature -> false
PASS | Missing header (secret configured) -> false      <- was true before the fix
PASS | Empty-string signature -> false
PASS | No secret configured -> true (caller's decision)
PASS | Equal-length wrong signature -> false
```

### 3.2 Fireblocks Webhook (`POST /api/fireblocks/webhook`)

**Mechanism**: RSA-SHA512 over the `fireblocks-signature` header. Enforcement is tiered by
environment: production requires a valid signature; sandbox tolerates a missing one (to ease local/
sandbox integration testing).

**Review process**: traced what determines whether an event is treated as production or sandbox.

**Finding (fixed)**: the determining `envName` came from a database lookup —
`workspaceId → fireblocks_workspace_sumsub_bindings → sumsub_credentials.env` — and
**`workspaceId` is a caller-controlled payload field**. Any lookup failure (no `workspaceId`, an
unbound workspace, a deactivated bound credential, or an unavailable database) fell back to the
default value `sandbox` → the lenient branch → **passed through with no signature required**. In
other words, the strength of a security control depended on a business configuration table being
filled in correctly, and one of the deciding factors was entirely attacker-controlled.

**Evidence**: a read-only query confirmed this was not a theoretical concern — at review time, a
real Workspace bound to a production credential was being handled as sandbox because its bound
credential had been deactivated.

**Fix**: the test was inverted to "**lenient only when an active sandbox credential positively
resolves; everything else requires a valid signature**." An unresolvable lookup no longer means
"treat as lowest risk" — it means "cannot confirm it is safe → be strict." Signature-check
observability logging was also added, recording each request's `workspaceId`, resolved credential,
enforcement tier, and signature status for ongoing monitoring.

**Verification** (the decision logic extracted and regression-tested against the real data observed
at review time):

```
Scenario                                              Before   After
Daily integration Workspace (active sandbox cred.)     lenient  lenient   <- zero impact on active integration
Workspace bound to a deactivated production credential lenient  strict    <- corrected
Payload with no workspaceId (attacker-controlled)      lenient  strict    <- bypass closed
Database unavailable                                   lenient  strict
```

Service startup, health checks, and protected-endpoint auth behavior were all confirmed unaffected.

**Section conclusion**: both webhook entry points previously had a "missing input defaults to
pass" gap in their signature checks. Both are now fixed to "missing input defaults to reject," while
preserving a reasonable lenient path that does not affect sandbox integration testing.

---

## 4. Fund-Freeze Integrity (Core Travel Rule Mechanism)

**Control objective**: as the beneficiary VASP, this system must freeze an inbound deposit before
its Travel Rule data has been confirmed compliant, and must not allow internal timing issues to
leave funds in a state that is "should be frozen but isn't" or "approved but never unfrozen."

**Review process**: examined the execution order between freezing and TR submission in
`services/fireblocks-transaction-service.js`, and the unfreeze-matching logic in
`services/freeze-coordinator-service.js`.

**Finding**: confirmed that the freeze action is scheduled **before any call that could trigger an
asynchronous Sumsub webhook** — i.e. freeze first, then submit the TR record, not the reverse. This
design eliminates a race condition that had previously been reproduced in practice: if Sumsub
finishes reviewing and pushes `applicantKytTxnApproved` back almost instantly after receiving the
submission (easy to hit in sandbox, or with an auto-review rule configured), and that webhook arrives
before the freeze API call completes, the unfreeze logic would find no matching freeze record and
skip outright — leaving that transaction frozen permanently, with no remaining mechanism to
auto-unfreeze it.

Freeze records are also registered under an `fb:{fbTxnId}`-prefixed key (as opposed to the
`applicantId` fallback key, which another transaction under the same `applicantId` could overwrite),
ensuring concurrent inbound deposits' freeze states cannot clobber one another.

**Supporting controls verified**:
- The freeze mapping is persisted to the `travel_rule_inbound_freezes` table and reloaded into
  memory via `rehydrateFreezeStore()` on service restart, so freeze state survives a restart (this
  had previously been documented as "pure in-memory, lost on restart" — corrected in Section 9)
- The `fireblocks_webhook_events` table uses an atomic database constraint
  (`INSERT ... ON CONFLICT DO NOTHING`) for idempotent webhook claiming, guarding against both
  sequential and concurrent redelivery from Fireblocks

**Section conclusion**: the freeze logic's execution ordering, idempotency, and durability were all
verified to meet the control objective — funds must be frozen before the compliance check clears,
and that state must not be lost to internal races or a restart. No gap requiring a fix was found in
this section; this is a re-confirmation of an existing correct implementation.

---

## 5. Credential & Sensitive Data Protection

**Control objective**: this system holds API credentials (including private keys) for both Sumsub
and Fireblocks, and handles customer identity data (the Travel Rule data exchange is itself a KYC
information exchange). Credentials and sensitive fields must not be exposed in plaintext, either at
rest or in runtime logs.

### 5.1 Credentials Encrypted at Rest (verified — no fix required)

Both `sumsub_credentials.secret_key_enc` and `fireblocks_workspaces.secret_key_pem_enc` are
AES-256-GCM encrypted before storage (`credential-crypto.js`). When the encryption key
`CREDENTIAL_ENCRYPTION_KEY` is unset, the encrypt/decrypt functions **throw outright, with no
plaintext fallback path** — this design choice was verified as correct: credential management
functionality is allowed to become unavailable rather than silently degrading to plaintext storage.

Password storage was likewise verified correct: `app_users.password_hash` uses a one-way bcryptjs
hash; no plaintext password was found in any log or database column.

### 5.2 Audit Log Redaction (fixed)

**Review process**: checked whether the `app_audit_log` table's write path redacts every known
sensitive field.

**Finding (fixed)**: `audit-log-service.js`'s redaction denylist, `SENSITIVE_KEYS`, did not include
`apptoken` — and the request-body field name for `POST/PATCH /api/tr/credentials` is exactly
`appToken` — so the Sumsub App Token was being written into the audit log's `request_body` column
in **plaintext**. The same field is already masked in the API's response, indicating the system had
already judged it sensitive; the gap was on the audit-logging side only.

**Fix**: added `apptoken`, `apitoken`, `sessionsecret`, and `credentialencryptionkey` to the
denylist.

**Verification**:

```json
Input  {"clientId":"acme","appToken":"sbx:abc123","secretKey":"s3cr3t","apiUrl":"...","nested":{"webhookSecret":"w","label":"keep"}}
Output {"clientId":"acme","appToken":"***","secretKey":"***","apiUrl":"...","nested":{"webhookSecret":"***","label":"keep"}}
```

Non-sensitive fields needed for auditing — `clientId`/`apiUrl`/`label` — are correctly preserved,
confirming no over-redaction.

**Section conclusion**: the credential-at-rest encryption scheme was verified correct; the audit-log
redaction gap that was found has been fixed. The denylist mechanism itself has a structural weakness
— newly added sensitive fields can be missed again — logged in the Section 10 risk register, with a
recommendation to evaluate an allowlist for pure-credential endpoints.

---

## 6. Access Control & Accountability

**Control objective**: administrative surfaces (credential management, Workspace management, manual
freeze/unfreeze, compliance operations) must require login, and all create/update/delete operations
must leave a traceable record of who did what and when.

### 6.1 Login-Wall Coverage (verified)

The `requireAuth` middleware is mounted ahead of static asset serving, covering every page and every
`/api/*` endpoint, with only the two webhook entry points (authenticated by signature, not session)
and the login page itself exempted. Coverage was verified to match expectations.

### 6.2 Operation Audit Log (verified)

`app_audit_log` records every `/api/*` create/update/delete request (`POST`/`PUT`/`PATCH`/`DELETE`),
written asynchronously after redaction (not blocking the primary response), and never affects the
business flow on a database failure.

### 6.3 Login-Wall Default Value (assessed — risk knowingly accepted)

**Review process**: traced the resolution chain for `AUTH_ENABLED`, across both the deployment
script and the application configuration.

**Finding**: `AUTH_ENABLED` defaults to disabled when not explicitly set, and that default is the
result of two stacked fallbacks: in production, `.env` is rendered from Secrets Manager by a deploy
script — if the key is missing from Secrets, misspelled, or `jq` is unavailable on the deploy
machine, it renders empty and ultimately lands on the "disabled" default — with no error raised at
any point. With the login wall disabled, credential management, Workspace private-key management,
manual unfreeze, and the audit log itself are all exposed without authentication.

**Disposition**: assessed jointly with the project owner, the **decision was made not to invert the
default** — the current production `.env` is already correctly configured to enabled, and the
`app_users` table has no default account or auto-bootstrap logic; forcibly inverting the default
would cause any environment with a configured database but no initialized admin account to end up
with "the login wall is active, but nobody can log in" — a silent lockout. On balance, **this risk
was judged acceptable once identified**, and detective (rather than preventive) controls were added
instead of changing the default behavior:

- On startup, if the login wall is detected as disabled, a prominent multi-line warning is printed,
  listing the high-risk endpoints thereby exposed
- The `/health` endpoint now includes an `authEnabled` field, letting monitoring systems detect this
  proactively without relying on someone reading startup logs

**Verification**:

```
AUTH_ENABLED=false -> startup log prints a warning block; /health.config.authEnabled = false
AUTH_ENABLED=true  -> no warning; /health.config.authEnabled = true;
                     unauthenticated GET to /api/audit-log and /api/tr/credentials both return 401
```

**Section conclusion**: login-wall coverage and the audit-log mechanism were verified correct. The
default-value risk was assessed and judged acceptable, with detection (not prevention) added as a
compensating control; the decision and its rationale are fully documented here for future review or
external audit.

---

## 7. Attack Surface Management

**Control objective**: no endpoint nominally labeled "test/debug only" should carry real business
side effects — particularly freezing a real transaction, writing a real compliance record, or
sending a real email — without proper isolation.

**Review process**: examined every endpoint labeled as a "mock test" in the code to confirm its
internal call chain is isolated from the real business path.

**Finding (addressed — removed outright)**: `POST /api/fireblocks/test/outbound` and
`POST /api/fireblocks/test/inbound` were labeled "mock tests," but invoked the **exact same**
processing function as a real Fireblocks webhook, `handleTransactionCreated()`, with every
request-body field (including transaction ID and recipient email) supplied directly by the caller —
producing **real side effects**: a real Sumsub Travel Rule record, a real Fireblocks freeze API call
(meaning a caller could name any real customer transaction and freeze it), and a real email
containing a Sumsub confirmation link sent to any address the caller specified.

**Caller verification before removal**: confirmed how these two endpoints were actually being used
before deleting them — `test/inbound` had **no live caller** (the one frontend button bound to it
called a handler function that was never defined anywhere in the repository); `test/outbound`'s only
real caller was a development CLI script. Database records showed these endpoints were last used 11
days before the review date, with all subsequent integration testing conducted via real Fireblocks
webhooks.

**Disposition**: removed outright rather than gating behind an environment switch — the project
already has three alternative paths that neither bypass signature verification nor let a caller
specify a Fireblocks transaction ID (a Fireblocks-side webhook redelivery, manual outbound direct
submission, and manual inbound check). Keeping a "non-production only" bypass would still require
maintaining that switch's correctness indefinitely, for a smaller benefit than outright removal.

**Verification**:

```
POST /api/fireblocks/test/outbound  -> 404 (removed)
POST /api/fireblocks/test/inbound   -> 404 (removed)
GET  /health                        -> 200 (unaffected)
GET  /api/fireblocks/webhook/recent -> 200 (unaffected)
No anomalies in startup logs
```

**Section conclusion**: the identified attack surface has been reduced, with the accompanying CLI
script, frontend dead code, and documentation references cleaned up in the same change — no partial
cleanup was left in an intermediate state.

---

## 8. Third-Party Dependency Security

**Control objective**: identify known vulnerabilities in dependencies and assess whether they land
on this system's actual business paths.

**Review process**: ran `npm audit --production` and assessed each finding for whether it hits code
this system actually exercises.

**Result**:

| Severity | Package | Issue | Hits this system? |
|----------|---------|-------|--------------------|
| **High** | nodemailer 6.10.1 | Email may be delivered to an unintended domain (Interpretation Conflict) | ⚠️ **Yes** — this system emails Sumsub WebSDK confirmation links, landing on this risk surface |
| Moderate | @azure/msal-node / uuid | Transitive dependency; missing buffer bounds check | Used by the Microsoft Graph mail-delivery path (not enabled in the current configuration) |
| Low | body-parser | An invalid `limit` value silently disables size enforcement | Fixable directly via `npm audit fix`, no further assessment needed |

The nodemailer finding was assessed individually because it lands on a real send path: upgrading to
9.x is a major-version change; `notification.service.js` uses only the stable `createTransport()`/
`sendMail()` APIs, so the upgrade surface is expected to be manageable, but it requires regression
testing across the Mailtrap, Mailgun SMTP, and Microsoft Graph delivery paths.

**Section conclusion**: the dependency scan is complete. One high-severity vulnerability was
identified and confirmed to land on a real risk surface; its remediation plan (major-version upgrade
plus three-path regression testing) has been assessed and is scheduled via the Section 10 risk
register. One low-severity item can be fixed directly with standard tooling.

---

## 9. Documentation Accuracy (as a Compliance-Supporting Control)

**Control objective**: compliance and engineering staff rely on `docs/PRD.md`, `docs/SCENARIOS.md`
and related documents to understand system behavior and judge go-live readiness. If the
documentation's description diverges from actual code behavior, compliance judgments can be made on
a false premise — so documentation accuracy is itself included in this review as a
supporting control.

**Review process**: compared each PRD section against its corresponding code implementation line by
line, with particular attention to descriptions touching fund safety and data durability.

**Key drift identified and corrected** (two items that would directly lead to an incorrect
compliance judgment):

| Drift | Potential consequence | Disposition |
|-------|------------------------|-------------|
| PRD documented the freeze mapping / hash sync-back / counterparty-profile capture as "pure in-memory Maps that must be migrated to durable storage before go-live" | All three had long since been persisted; judging go-live readiness by the old text would reach the **wrong conclusion** that the system is not yet fit to launch | Corrected to reflect the current persisted architecture |
| PRD documented the inbound flow as "submit TR, then freeze" | That ordering had already been changed to "freeze, then submit" in a prior fix (see Section 4); the old text described exactly the flow known to contain a race condition | Corrected to reflect the current execution order, with an explanation of the race it eliminates |

**Other drift synchronized**: the data-model section was expanded from 8 documented tables to the
actual 28; the API endpoint reference was expanded from roughly 40 to roughly 90 endpoints; two
previously recorded "Sumsub 404 limitations" (suspected to require contacting Sumsub customer
success for account-side enablement) were re-examined and confirmed to have been misdiagnoses caused
by an incorrect endpoint/request-body shape — corrected to the proper calling convention, preventing
future developers from following the documentation into an endpoint that always fails.

**Disposition scope**: `docs/PRD.md`, `docs/PRD_EN.md`, `docs/SCENARIOS.md`,
`docs/INTEGRATION_GUIDE.md`, `docs/INTEGRATION_GUIDE_EN.md`, `README.md`, and `README_EN.md` have all
been cross-checked and corrected.

**Section conclusion**: consistency between the documentation and code behavior was verified; the
two drift items that would directly mislead compliance judgment have been corrected, and the
remaining coverage/endpoint-list drift has been synchronized.

---

## 10. Risk Register (Lower Priority, Tracked Ongoing)

The following items were assessed and judged to **not affect the current conclusion that the
system's compliance controls are operating effectively**. They are not closed out within the scope
of this report and are carried into regular iteration planning:

| ID | Item | Current State | Compensating Measure / Plan |
|----|------|----------------|-------------------------------|
| C-04 residual | The login-wall default itself remains "disabled" (see §6.3, risk accepted) | Detection added; default behavior unchanged | Recommend the deploy script fail explicitly on missing configuration, removing the fallback path at its source |
| C-05 | `POST /auth/login` has no rate limiting, failure counting, or account lockout | Passwords are correctly hashed; exposure is limited to online brute force | Recommend a rate-limiting middleware plus lockout after consecutive failures |
| C-06 | The session cookie's `secure` attribute is coupled to the "behind a reverse proxy" configuration | No impact observed on the current deployment | Recommend splitting into an independent, secure-by-default setting |
| D-02 | nodemailer carries an identified high-severity dependency vulnerability (see §8) | Remediation plan assessed; requires a major-version upgrade | Schedule the upgrade and regression-test all three mail-delivery paths |
| D-03 | Freeze state's in-memory map and its persisted shadow table are written via a best-effort, asynchronous dual write | A manual re-registration endpoint exists as a mitigation | Recommend an explicit alert channel for write failures, plus a consistency monitoring metric |
| D-04 | The audit log applies no length cap to oversized request bodies | Known theoretical risk; no actual incident observed | Recommend truncating the request body before it is persisted |

---

## Appendix: Code Changes Made in This Round

Provided for engineering reference, mapped one-to-one to the controls in Sections 3–7:

| File | Change | Corresponding Control |
|------|--------|------------------------|
| `src/webhooks/sumsub-signature.js` | Missing signature header changed from default-pass to default-reject; comparison switched to a constant-time algorithm | §3.1 |
| `src/routes/tr-routes.js` | Signature-check condition completed with the missing negative branch, closing the silent-skip path | §3.1 |
| `src/routes/fireblocks-routes.js` | Signature-check criterion inverted to "lenient only when an active sandbox credential positively resolves"; added observability logging; removed the two mock test endpoints and their dead-code references | §3.2, §7 |
| `src/services/audit-log-service.js` | Added the missing sensitive fields to the redaction list | §5.2 |
| `src/index.js` | Added a startup warning when the login wall is disabled; `/health` now exposes the login-wall state | §6.3 |
| `scripts/test-mock-tr.js` | Deleted entirely (the accompanying CLI, with no independent business logic) | §7 |
| `package.json` | Removed the corresponding npm script entries | §7 |
| `public/travel-rule-console.html` | Removed the corresponding frontend dead code | §7 |
| `docs/PRD.md`, `docs/PRD_EN.md`, `docs/SCENARIOS.md`, `docs/INTEGRATION_GUIDE.md`, `docs/INTEGRATION_GUIDE_EN.md`, `README.md`, `README_EN.md` | Synchronized and corrected documentation drift | §9 |

All code changes have passed `node --check` syntax validation, standalone assertion-script
verification, and service start/stop comparison testing, and have been committed to the repository
(commit `834c480`).

---

*End of report. This report is based on static code review and non-destructive runtime verification
and does not constitute a penetration test report. A live reproduction of the signature-verification
fixes in Section 3 in a pre-production environment is recommended as a final confirmation before
go-live.*
