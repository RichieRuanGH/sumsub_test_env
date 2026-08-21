# `levelName` vs. `type: 'travelRule'`

**Version**: v1
**Audience**: Engineers who need to understand or modify the Travel Rule submission logic
**Last Updated**: 2026-08-19

---

## Table of Contents

- [`levelName` vs. `type: 'travelRule'`](#levelname-vs-type-travelrule)
  - [Table of Contents](#table-of-contents)
  - [1. Background](#1-background)
  - [2. One-Line Summary](#2-one-line-summary)
  - [3. Mechanism A: `levelName` (which WebSDK Level configuration to use)](#3-mechanism-a-levelname-which-websdk-level-configuration-to-use)
  - [4. Mechanism B: `type: 'travelRule'` + a dedicated endpoint (tells Sumsub this is a TR submission)](#4-mechanism-b-type-travelrule--a-dedicated-endpoint-tells-sumsub-this-is-a-tr-submission)
  - [5. The hybrid case: the manual direct-submit panel's wildcard path](#5-the-hybrid-case-the-manual-direct-submit-panels-wildcard-path)
  - [6. A different, easily-confused `levelName`: KYC/KYB](#6-a-different-easily-confused-levelname-kyckyb)
  - [7. Quick Reference](#7-quick-reference)

---

## 1. Background

This system has two entirely different paths for "submitting to Sumsub so it runs a Travel Rule check": one goes through the WebSDK (the user fills in information on a frontend page), and one is the backend submitting the complete sender/beneficiary identity to Sumsub directly, skipping the SDK, fully automated. The two paths depend on two different fields to actually "do the work" — `levelName` and `type: 'travelRule'` — which are easy to mistake for two names for the same thing. They are not. This document separates their responsibilities, trigger points, and code locations, for reference during future debugging or changes.

## 2. One-Line Summary

- **`levelName`** answers "which Level/questionnaire configuration should drive this Sumsub interaction" — it only matters when **Sumsub needs to open a WebSDK session, or needs to implicitly create a new Applicant**.
- **`type: 'travelRule'` plus the dedicated `/resources/applicants/{id}/kyt/txns/-/data` endpoint** is what actually tells Sumsub "this submission is a Travel Rule data exchange record, not something else" — whether or not a WebSDK is involved, submitting a KYT record always relies on this field + endpoint combination, never on `levelName`.

## 3. Mechanism A: `levelName` (which WebSDK Level configuration to use)

Every call that uses `levelName` hits `POST /resources/tr/sdk/init` (or a derived permalink/websdk-link endpoint) — in essence, **opening a WebSDK session**. `levelName` tells Sumsub "run this interaction using this Level's questionnaire/rule configuration" — that Level must be configured as a Travel Rule type on the Sumsub Dashboard side, or the flow won't run correctly; passing the wrong Level (e.g. a KYC-only Level) will misbehave or error outright.

| Trigger | Code Location | Notes |
|---|---|---|
| Outbound Branch 2 (WebSDK collection) | `modules/src/travel-rule/travel-rule.service.js:96` (`initWebSDKToken`) | Called from `src/services/fireblocks-transaction-service.js:727`, `src/services/company-outbound-service.js:196` |
| Inbound WebSDK fallback | `modules/src/travel-rule/travel-rule.service.js:421` (`initInboundWebSDK`) | Called from `fireblocks-transaction-service.js:545`, `src/routes/tr-routes.js:613` (inbound-check Step B when no directory match) |
| `POST /api/tr/init/out` | `src/routes/tr-routes.js:277` | Manually/back-office-triggered outbound WebSDK |
| `POST /api/tr/init/in` | `src/routes/tr-routes.js:433` | Manually-triggered inbound WebSDK |
| On-hold remediation fallback link | `src/services/unhosted-wallet-service.js:221` (`trySdkInitLink`) | Generic confirmation link when no `applicantAction` is found (see `docs/SCENARIOS.md` §3.7) |
| `POST /api/tr/txns/:txnId/websdk-link` | `src/routes/tr-routes.js:838` | Prefers the level returned by an `applicantAction`, falling back to this default when none is found |

All of these values ultimately resolve through `getTrLevelName()` in `src/services/level-settings-service.js` — a runtime-configurable value backed by the `app_level_settings` database table (editable from the Travel Rule page's "Level Config" panel), whose first entry defaults to `travel-rule-sdk`; the same-named constant in `src/config.js:69` is only the fallback default used when the database is unavailable, and business logic never reads it directly.

## 4. Mechanism B: `type: 'travelRule'` + a dedicated endpoint (tells Sumsub this is a TR submission)

These are **direct KYT record submissions** that don't go through the WebSDK, and therefore don't need (or pass) `levelName` at all — either because this path uses an already-existing Applicant (which already has a Level), or because the notion of "which Level questionnaire" simply doesn't apply here. What actually marks a submission as Travel Rule is the `type: 'travelRule'` field in the request body, combined with the `POST /resources/applicants/{applicantId}/kyt/txns/-/data` endpoint itself.

| Trigger | Code Location | Endpoint |
|---|---|---|
| Outbound Branch A (fully automated) | `modules/src/travel-rule/travel-rule.service.js:40-87` (`submitTravelRuleAutomated`) | `POST /resources/applicants/{applicantId}/kyt/txns/-/data` |
| Inbound After Deposit direct submission | `modules/src/travel-rule/travel-rule.service.js:255-382` (`createInboundTravelRule`) | Same endpoint, `info.direction: 'in'` |
| Manual outbound direct submission (when `applicantId` is known) | `src/services/direct-submission-service.js:76-92` (`buildRequestBody`) | Same endpoint (see Section 5 for the exception) |

The request-body shape is essentially identical across all three: `{ txnId, type: 'travelRule', applicant, counterparty, info: { direction, amount, currencyCode, ... }, txnDate }` — no `levelName` field.

## 5. The hybrid case: the manual direct-submit panel's wildcard path

`direct-submission-service.js:146-149` is the one place where the two mechanisms intersect. When the manual direct-submit panel (`POST /api/tr/direct-submit`) is used for a sender with **no** pre-registered `applicantId` (a purely manual-entry scenario), it takes the wildcard path:

```
POST /resources/applicants/-/kyt/txns/-/data?levelName=<...>
```

Here `levelName` appears as a **query parameter** — not to mark the submission as Travel Rule (that's still `type: 'travelRule'` in the body), but because Sumsub needs to **implicitly create a new Applicant** and must know which Level to assign it under. Once `applicantId` is known (e.g. selected from the "our company clients" dropdown, which already has a Sumsub Applicant), the call switches back to `/resources/applicants/{applicantId}/kyt/txns/-/data`, and `levelName` is no longer needed — an existing Applicant already has a Level.

```js
// src/services/direct-submission-service.js
const levelName = params.levelName || await levelSettings.getTrLevelName();
const path = applicantId
  ? `/resources/applicants/${encodeURIComponent(applicantId)}/kyt/txns/-/data`
  : `/resources/applicants/-/kyt/txns/-/data?levelName=${encodeURIComponent(levelName)}`;
```

The request body (`buildRequestBody()`) is identical either way and always carries `type: 'travelRule'` — `levelName` only affects whether that query parameter gets appended, never the body content.

## 6. A different, easily-confused `levelName`: KYC/KYB

**This system has an entirely separate `levelName` that just happens to share the name**: the KYC/KYB Level used when creating a Sumsub Applicant (identity verification, not Travel Rule):

| Variable | Default | Purpose |
|---|---|---|
| `KYC_LEVEL_INDIVIDUAL` | `Level 1: OTC_MS 10.07.26` | KYC Level used when creating an individual customer's Applicant |
| `KYC_LEVEL_COMPANY` | `basic-kyb-level OTC` | KYB Level used when creating a company customer's Applicant |

Code location: `src/services/applicant-service.js`, `modules/src/applicant/applicant.service.js` (`getOrCreateApplicant()`), corresponding to endpoint `POST /resources/applicants?levelName=`. These two values are configured independently from `TR_LEVEL_NAME` (Section 3's `travel-rule-sdk`) via `level-settings-service.js`, and changing one never affects the other. When debugging a `levelName`-related error, first confirm whether it belongs to this KYC/KYB mechanism or Section 3's Travel Rule WebSDK mechanism — the two correspond to entirely different Level configurations on the Sumsub Dashboard.

## 7. Quick Reference

| Question | Answer |
|---|---|
| Will this call open a WebSDK session? | Yes → needs `levelName` (Section 3); No (direct KYT submission) → doesn't need one, relies on `type: 'travelRule'` (Section 4) |
| Is the endpoint `/resources/tr/sdk/init` or `/resources/applicants/.../kyt/txns/-/data`? | The former uses `levelName`; the latter uses `type: 'travelRule'` — `levelName` only appears there when the Applicant is unknown (the `-` wildcard), and even then as a query parameter, not a body field |
| Is the `levelName` in this error message the TR one or the KYC/KYB one? | Check the endpoint: `accessTokens/sdk` or `applicants?levelName=` → KYC/KYB (Section 6); `tr/sdk/init` or anything under `kyt/txns` → Travel Rule (Sections 3/4/5) |
| Want to change the default Travel Rule Level? | The Travel Rule page's "Level Config" panel, or edit the `app_level_settings` table directly; `.env`'s `TR_LEVEL_NAME` is only the fallback used when the database is unavailable |
