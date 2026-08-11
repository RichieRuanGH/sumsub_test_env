# Login Authentication + Manual-Operation Audit Log

**Version**: v1
**Audience**: Engineers responsible for deploying/operating this system
**Last Updated**: 2026-08-11

---

## Table of Contents

- [Login Authentication + Manual-Operation Audit Log](#login-authentication--manual-operation-audit-log)
  - [Table of Contents](#table-of-contents)
  - [1. Background and Goals](#1-background-and-goals)
  - [2. Design Overview](#2-design-overview)
  - [3. Files Involved](#3-files-involved)
  - [4. Environment Variables](#4-environment-variables)
  - [5. Enabling It](#5-enabling-it)
  - [6. Account Management](#6-account-management)
  - [7. Audit Log](#7-audit-log)
  - [8. Security Notes](#8-security-notes)
  - [9. Known Limitations (Out of v1 Scope)](#9-known-limitations-out-of-v1-scope)
  - [10. Troubleshooting](#10-troubleshooting)

---

## 1. Background and Goals

The project is deployed on a company server for internal staff use. Many of the system's manual operations touch sensitive material — entering Fireblocks private keys, freezing/unfreezing inbound/outbound transfers, switching compliance credentials — and previously, anyone who knew the URL could access all of it directly, with no identity check and no record of who did what. This change adds two capabilities:

- **Login gate**: no management page or `/api/*` endpoint is reachable without logging in (the two external webhook endpoints are the exception).
- **Manual-operation audit log**: records "who called which endpoint and when," for after-the-fact review.

**Not affecting existing business logic** was a hard constraint: authentication and auditing are both implemented as request-level middleware inserted at the very front of the middleware chain — no existing route file's business code was touched. It's disabled by default (`AUTH_ENABLED=false`) and must be explicitly turned on.

## 2. Design Overview

| Purpose | Choice | Note |
|---|---|---|
| Password hashing | `bcryptjs` | Pure-JS implementation, avoiding native `bcrypt` failing to build on the `node:18-alpine` image (no compiler toolchain installed) |
| Login state | `express-session` (server-side session, not JWT) | Logout is just `session.destroy()` — takes effect immediately, no refresh-token complexity |
| Session store | Postgres (`connect-pg-simple`) | Reuses the project's existing `DATABASE_URL`; doesn't introduce Redis (the Redis container is already running, but the project's code doesn't use it for anything yet) |
| Idle timeout | `express-session`'s `rolling: true` + `maxAge` | Every request resets the countdown — the session expires only after N minutes with zero requests, not a flat N minutes after login |

**Request-processing order** (`src/index.js`): body parsing → (when `AUTH_ENABLED=true`) `session` → `requireAuth` → `auditLog` → `express.static('public')` → the individual business routers.

- `requireAuth`: allowlists a handful of paths (health check, login page, login/logout/current-user endpoints, the two webhooks) and passes them straight through; every other request is checked against `req.session.user` — API paths get a `401` when unauthenticated, page paths get redirected to `/login.html`. When `AUTH_ENABLED=false`, every request passes through unconditionally.
- `auditLog`: only records `POST/PUT/PATCH/DELETE` requests under `/api/*`, explicitly excluding the two webhooks (which already have their own event-log tables). The request body is redacted before being persisted (see [Section 7](#7-audit-log)). This middleware is **not gated by `AUTH_ENABLED`** — in an unauthenticated scenario, `user_id`/`username` are simply recorded as `NULL`.

## 3. Files Involved

```
docker/init_app_auth.sql                    # New tables: app_users / session / app_audit_log
src/config.js                                # New config.auth block
src/index.js                                 # Wires in the session middleware + requireAuth + auditLog + /auth routes
src/middleware/auth-middleware.js            # requireAuth() / auditLog()
src/routes/auth-routes.js                    # POST /auth/login, /auth/logout, GET /auth/me
src/routes/audit-log-routes.js               # GET /api/audit-log (audit log queries)
src/services/user-persistence-service.js     # CRUD on app_users + bcrypt password verification
src/services/audit-log-service.js            # Writes to app_audit_log + redaction + queries
public/login.html                            # Login page (fully inline CSS/JS, no separate static assets)
public/travel-rule.html + js/travel-rule.js  # The "📜 Audit Log" viewer page (p-auditlog panel + loadAuditLog())
scripts/create-admin-user.js                 # CLI: creates an account (v1 has no self-registration, no admin UI)
scripts/change-password.js                   # CLI: changes an existing account's password
```

## 4. Environment Variables

Configured in `.env`; `docker-compose.yml`'s explicit `app.environment` allowlist has also been updated to forward these (in this project, `.env` variables aren't automatically passed into the container — only ones listed under `environment:` are).

| Variable | Default | Description |
|---|---|---|
| `AUTH_ENABLED` | `false` | Master switch for the login wall. When `false`, all the code ships but stays inactive — every existing page/endpoint behaves unchanged |
| `SESSION_SECRET` | none, required | Session cookie signing secret. **Every environment should generate its own with `openssl rand -hex 32` — never reuse one across environments** |
| `SESSION_IDLE_TIMEOUT_MINS` | `5` | Minutes of inactivity before auto-logout (rolling refresh, not a fixed expiry) |
| `BEHIND_REVERSE_PROXY` | `false` | Whether the service is deployed behind an HTTPS reverse proxy (nginx/Caddy, etc.) — controls both `trust proxy` and the cookie's `secure` flag together, see [Section 8](#8-security-notes) |

When `AUTH_ENABLED=true` but `SESSION_SECRET` isn't set, `express-session` throws at startup — this is a deliberate "fail to start" rather than "silently fall back to an insecure default secret."

## 5. Enabling It

```bash
# 1. Generate a real session secret in .env (don't use the example value from this doc)
openssl rand -hex 32

# 2. Edit .env
AUTH_ENABLED=true
SESSION_SECRET=<the value generated above>

# 3. Restart the app container (if this is the first time enabling it, the database migration
#    docker/init_app_auth.sql needs to be run manually first — docker-entrypoint-initdb.d only runs
#    the first time the postgres data volume is initialized; an already-running database won't
#    automatically pick up a new migration file)
docker exec -i sumsub-postgres psql -U sumsub_user -d sumsub_testdb < docker/init_app_auth.sql
docker compose up -d app
```

Once enabled, visiting any page redirects to `/login.html`; calling an `/api/*` endpoint while unauthenticated returns `401`.

## 6. Account Management

v1 has no self-registration and no account-management page — accounts are created via a CLI script:

```bash
docker exec -it sumsub-app node scripts/create-admin-user.js <username> <password> [displayName]
```

- The password must be at least 8 characters (validated inside the script); it's stored as a one-way `bcryptjs` hash — the plaintext password is never persisted or logged anywhere.
- Creating a username that already exists throws an error; it never silently overwrites.
- There's currently no change-password endpoint/page — changing one uses another CLI script:

  ```bash
  docker exec -it sumsub-app node scripts/change-password.js <username> <newPassword>
  ```

  Internally it looks the account up by username, then calls `user-persistence-service.js`'s `changePassword(id, newPassword)`. Changing the password doesn't affect that account's currently-logged-in sessions (a session only stores `id`/`username`/`displayName`, never the password itself) — to force other devices to re-authenticate immediately, you'd need to separately clear the corresponding row(s) in the `session` table; this script doesn't do that.
- The `app_users` table has a `status` column (`active`/`disabled`) — disabling an account doesn't require deleting the row, just flip this column (`setStatus()`).

## 7. Audit Log

The `app_audit_log` table records every write request (`POST/PUT/PATCH/DELETE`) under `/api/*` (GET queries aren't recorded, to avoid the table being flooded by high-frequency list-page reads):

| Column | Description |
|---|---|
| `user_id` / `username` | The operator; `NULL` in an unauthenticated scenario (`AUTH_ENABLED=false`) |
| `method` / `path` | HTTP method + request path |
| `status_code` / `duration_ms` | Response status code + duration |
| `request_body` | Request body (JSONB), redacted |
| `ip` / `created_at` | Source IP + timestamp |

**Redaction**: `audit-log-service.js`'s `redact()` recursively replaces known-sensitive fields — `password`/`secretKey`/`secretKeyPem`/`privateKey`/`apiKey`/`clientSecret`/`webhookSecret`/`token` (case-insensitive) — with `"***"` before persisting. This system's manual endpoints genuinely include scenarios like entering a Fireblocks private key or Sumsub credentials — the audit log must never store that raw material as plaintext.

Login/logout themselves aren't under `/api/*`, so they aren't captured by this generic middleware — but `auth-routes.js` separately calls `audit-log-service.record()` once per login/logout, so those events are still queryable in `app_audit_log` (with `path` being `/auth/login`/`/auth/logout`).

**Viewing it**: the "📜 Audit Log" tab at the top of the Travel Rule page — the list supports filtering by a path keyword and switching the row count (50/100/300), backed by `GET /api/audit-log?limit=&path=` (`src/routes/audit-log-routes.js`). This endpoint is protected by `requireAuth` like every other `/api/*` route — unauthenticated access gets a `401`. It's a GET request itself, so it isn't captured by the `auditLog` middleware (which only records POST/PUT/PATCH/DELETE) — viewing the log doesn't create a log entry about itself.

You can also query the table directly:

```sql
SELECT * FROM app_audit_log ORDER BY id DESC LIMIT 50;
```

## 8. Security Notes

- **Logout takes effect immediately, with no grace period**: `POST /auth/logout` calls `session.destroy()`; any further request with the same cookie is treated as unauthenticated.
- **Idle timeout**: defaults to auto-logout after 5 minutes with no requests (`SESSION_IDLE_TIMEOUT_MINS`); every request resets this countdown.
- **Reverse proxy**: if the company server puts this service behind an HTTPS reverse proxy, set `BEHIND_REVERSE_PROXY=true` — this turns on both Express's `trust proxy` and the session cookie's `secure` flag together. Getting this wrong can mean the secure cookie fails to be written by the browser behind the proxy, causing an immediate re-prompt to log in right after a successful login. If the server runs plain HTTP directly, keep it `false`.
- **Database unavailability fails closed, not open**: this is the one place in the project that deliberately does *not* follow the "gracefully degrade when the database is unavailable" convention used everywhere else — when `AUTH_ENABLED=true` but the database is unreachable, login/session verification errors out outright, rather than letting the login wall become a no-op.
- **The two webhook endpoints never go through this auth/audit logic at all**: they authenticate via Sumsub's/Fireblocks' own signature verification, not a browser session, and their paths are hardcoded into the allowlist.

## 9. Known Limitations (Out of v1 Scope)

- No account-management UI (adding/removing accounts, changing passwords) — unlike the audit log, account management doesn't have a frontend page yet, only CLI scripts.
- No role/permission distinction — the `app_users` table schema leaves room to extend this, but v1 only has one tier: "logged in, or not."
- `index_codex.js` is out of scope for this change — `package.json`'s actual entry point is `src/index.js`; the former is an unreferenced legacy file.

## 10. Troubleshooting

| Symptom | Likely Cause |
|---|---|
| `AUTH_ENABLED=true` but every page returns 500 | `SESSION_SECRET` isn't configured, or the database is unreachable (`DATABASE_URL` unset / `docker/init_app_auth.sql` hasn't been run yet) |
| Redirected back to the login page immediately after a successful login | Likely `BEHIND_REVERSE_PROXY` isn't set correctly for a reverse-proxy deployment, so the secure cookie isn't being written properly |
| Changes to `.env` don't take effect | Forgot to restart the `app` container (`docker compose up -d app`); or a newly added variable is missing from `docker-compose.yml`'s `app.environment` allowlist, so the container still can't see it |
| A particular operation is missing from the audit log table | Confirm the request method was `POST/PUT/PATCH/DELETE` (GET isn't recorded) and the path is under `/api/*` |
