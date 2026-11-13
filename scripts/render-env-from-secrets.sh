#!/usr/bin/env bash
# Rebuild /opt/app/.env from AWS Secrets Manager.
# Intended to run on the EC2 host (user_data first boot + every CI deploy).
#
# Env (optional overrides; defaults match travel-rule-middle/dev/*):
#   AWS_DEFAULT_REGION / AWS_REGION
#   APP_PORT (default 3000)
#   SECRET_PREFIX (default travel-rule-middle/dev)
#   DB_PASSWORD_SECRET, SUMSUB_APP_TOKEN_SECRET, ... (full secret ids)
set -euo pipefail

REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-ap-southeast-2}}"
APP_PORT="${APP_PORT:-3000}"
SECRET_PREFIX="${SECRET_PREFIX:-travel-rule-middle/dev}"
ENV_FILE="${ENV_FILE:-/opt/app/.env}"

DB_PASSWORD_SECRET="${DB_PASSWORD_SECRET:-${SECRET_PREFIX}/db-password}"
SUMSUB_APP_TOKEN_SECRET="${SUMSUB_APP_TOKEN_SECRET:-${SECRET_PREFIX}/sumsub-app-token}"
SUMSUB_SECRET_KEY_SECRET="${SUMSUB_SECRET_KEY_SECRET:-${SECRET_PREFIX}/sumsub-secret-key}"
WEBHOOK_SECRET_SECRET="${WEBHOOK_SECRET_SECRET:-${SECRET_PREFIX}/webhook-secret}"
MAILTRAP_CREDENTIALS_SECRET="${MAILTRAP_CREDENTIALS_SECRET:-${SECRET_PREFIX}/mailtrap-credentials}"
REAL_SMTP_CREDENTIALS_SECRET="${REAL_SMTP_CREDENTIALS_SECRET:-${SECRET_PREFIX}/real-smtp-credentials}"
FIREBLOCKS_API_KEY_SECRET="${FIREBLOCKS_API_KEY_SECRET:-${SECRET_PREFIX}/fireblocks-api-key}"
CREDENTIAL_ENCRYPTION_KEY_SECRET="${CREDENTIAL_ENCRYPTION_KEY_SECRET:-${SECRET_PREFIX}/credential-encryption-key}"
SESSION_SECRET_SECRET="${SESSION_SECRET_SECRET:-${SECRET_PREFIX}/session-secret}"
APP_SETTINGS_SECRET="${APP_SETTINGS_SECRET:-${SECRET_PREFIX}/app-settings}"

get_secret() {
  aws secretsmanager get-secret-value \
    --secret-id "$1" \
    --region "$REGION" \
    --query SecretString \
    --output text 2>/dev/null || echo ""
}

json_get() {
  # json_get '{"a":"1"}' a   → 1  (empty if missing)
  local json="$1" key="$2"
  if [ -z "$json" ] || [ "$json" = "None" ]; then
    echo ""
    return
  fi
  echo "$json" | jq -r --arg k "$key" 'if type=="object" then (.[$k] // "") else "" end' 2>/dev/null \
    | sed 's/^null$//'
}

echo "==> rendering $ENV_FILE from Secrets Manager (prefix=$SECRET_PREFIX)"

DB_PASSWORD="$(get_secret "$DB_PASSWORD_SECRET")"
SUMSUB_APP_TOKEN="$(get_secret "$SUMSUB_APP_TOKEN_SECRET")"
SUMSUB_SECRET_KEY="$(get_secret "$SUMSUB_SECRET_KEY_SECRET")"
WEBHOOK_SECRET="$(get_secret "$WEBHOOK_SECRET_SECRET")"
FIREBLOCKS_API_KEY="$(get_secret "$FIREBLOCKS_API_KEY_SECRET")"
CREDENTIAL_ENCRYPTION_KEY="$(get_secret "$CREDENTIAL_ENCRYPTION_KEY_SECRET")"
SESSION_SECRET="$(get_secret "$SESSION_SECRET_SECRET")"

MAILTRAP_JSON="$(get_secret "$MAILTRAP_CREDENTIALS_SECRET")"
MAILTRAP_USER="$(json_get "$MAILTRAP_JSON" user)"
MAILTRAP_PASS="$(json_get "$MAILTRAP_JSON" pass)"

SETTINGS_JSON="$(get_secret "$APP_SETTINGS_SECRET")"
REAL_SMTP_JSON="$(get_secret "$REAL_SMTP_CREDENTIALS_SECRET")"
AUTH_ENABLED="$(json_get "$SETTINGS_JSON" AUTH_ENABLED)"
SESSION_IDLE_TIMEOUT_MINS="$(json_get "$SETTINGS_JSON" SESSION_IDLE_TIMEOUT_MINS)"
BEHIND_REVERSE_PROXY="$(json_get "$SETTINGS_JSON" BEHIND_REVERSE_PROXY)"
DEFAULT_NOTIFY_EMAIL="$(json_get "$SETTINGS_JSON" DEFAULT_NOTIFY_EMAIL)"
EMAIL_FROM_NAME="$(json_get "$SETTINGS_JSON" EMAIL_FROM_NAME)"
EMAIL_FROM_ADDRESS="$(json_get "$SETTINGS_JSON" EMAIL_FROM_ADDRESS)"
TR_LEVEL_NAME="$(json_get "$SETTINGS_JSON" TR_LEVEL_NAME)"
APP_BASE_URL_SETTING="$(json_get "$SETTINGS_JSON" APP_BASE_URL)"
# 默认/单 Workspace 凭证是 mainnet 还是 testnet（决定它读写哪套 Fireblocks 资产对照表，见 docs/ASSET_CODE_MAPPING.md）。
# 在 APP_SETTINGS 密钥 JSON 里加 "FIREBLOCKS_NETWORK_TYPE": "mainnet" 即可；缺省 testnet。
# Whether the default/single-workspace credentials are mainnet or testnet (decides which Fireblocks asset lookup set they
# read/write, see docs/ASSET_CODE_MAPPING_EN.md). Add "FIREBLOCKS_NETWORK_TYPE": "mainnet" to the APP_SETTINGS secret JSON;
# defaults to testnet.
FIREBLOCKS_NETWORK_TYPE="$(json_get "$SETTINGS_JSON" FIREBLOCKS_NETWORK_TYPE)"

# Optional real-mail fields: dedicated secret first, then app-settings fallback
pick_setting() {
  local key="$1"
  local from_smtp
  from_smtp="$(json_get "$REAL_SMTP_JSON" "$key")"
  if [ -n "$from_smtp" ]; then
    printf '%s' "$from_smtp"
  else
    json_get "$SETTINGS_JSON" "$key"
  fi
}

REAL_MAIL_TRANSPORT="$(pick_setting REAL_MAIL_TRANSPORT)"
REAL_SMTP_HOST="$(pick_setting REAL_SMTP_HOST)"
REAL_SMTP_PORT="$(pick_setting REAL_SMTP_PORT)"
REAL_SMTP_USER="$(pick_setting REAL_SMTP_USER)"
REAL_SMTP_PASS="$(pick_setting REAL_SMTP_PASS)"
REAL_SMTP_SECURE="$(pick_setting REAL_SMTP_SECURE)"
REAL_EMAIL_FROM_NAME="$(pick_setting REAL_EMAIL_FROM_NAME)"
REAL_EMAIL_FROM_ADDRESS="$(pick_setting REAL_EMAIL_FROM_ADDRESS)"
GRAPH_TENANT_ID="$(json_get "$SETTINGS_JSON" GRAPH_TENANT_ID)"
GRAPH_CLIENT_ID="$(json_get "$SETTINGS_JSON" GRAPH_CLIENT_ID)"
GRAPH_CLIENT_SECRET="$(json_get "$SETTINGS_JSON" GRAPH_CLIENT_SECRET)"
GRAPH_SENDER_MAILBOX="$(json_get "$SETTINGS_JSON" GRAPH_SENDER_MAILBOX)"

# Defaults when secret missing / field omitted
AUTH_ENABLED="${AUTH_ENABLED:-false}"
SESSION_IDLE_TIMEOUT_MINS="${SESSION_IDLE_TIMEOUT_MINS:-30}"
BEHIND_REVERSE_PROXY="${BEHIND_REVERSE_PROXY:-false}"
EMAIL_FROM_NAME="${EMAIL_FROM_NAME:-Travel Rule System}"
EMAIL_FROM_ADDRESS="${EMAIL_FROM_ADDRESS:-noreply@example.com}"
TR_LEVEL_NAME="${TR_LEVEL_NAME:-travel-rule-sdk}"
REAL_MAIL_TRANSPORT="${REAL_MAIL_TRANSPORT:-smtp}"
REAL_SMTP_PORT="${REAL_SMTP_PORT:-587}"
REAL_SMTP_SECURE="${REAL_SMTP_SECURE:-false}"

if [ -n "$APP_BASE_URL_SETTING" ]; then
  APP_BASE_URL="$APP_BASE_URL_SETTING"
else
  PUBLIC_IP="$(curl -s --connect-timeout 2 http://169.254.169.254/latest/meta-data/public-ipv4 || true)"
  if [ -n "$PUBLIC_IP" ]; then
    APP_BASE_URL="http://${PUBLIC_IP}:${APP_PORT}"
  else
    APP_BASE_URL="http://localhost:${APP_PORT}"
  fi
fi

if [ -z "$DB_PASSWORD" ]; then
  echo "error: db-password secret empty ($DB_PASSWORD_SECRET)" >&2
  exit 1
fi
if [ -z "$CREDENTIAL_ENCRYPTION_KEY" ]; then
  echo "warning: credential-encryption-key empty — multi-tenant Sumsub credential crypto will not work" >&2
fi
if [ "$AUTH_ENABLED" = "true" ] && [ -z "$SESSION_SECRET" ]; then
  echo "error: AUTH_ENABLED=true but session-secret is empty" >&2
  exit 1
fi

umask 077
cat > "$ENV_FILE" <<EOF
NODE_ENV=production
PORT=${APP_PORT}

DATABASE_URL=postgresql://sumsub_user:${DB_PASSWORD}@postgres:5432/sumsub_testdb

SUMSUB_APP_TOKEN=${SUMSUB_APP_TOKEN}
SUMSUB_SECRET_KEY=${SUMSUB_SECRET_KEY}
SUMSUB_API_URL=https://api.sumsub.com
WEBHOOK_SECRET=${WEBHOOK_SECRET}
TR_LEVEL_NAME=${TR_LEVEL_NAME}

MAILTRAP_HOST=sandbox.smtp.mailtrap.io
MAILTRAP_PORT=2525
MAILTRAP_USER=${MAILTRAP_USER}
MAILTRAP_PASS=${MAILTRAP_PASS}
EMAIL_FROM_NAME=${EMAIL_FROM_NAME}
EMAIL_FROM_ADDRESS=${EMAIL_FROM_ADDRESS}
DEFAULT_NOTIFY_EMAIL=${DEFAULT_NOTIFY_EMAIL}

FIREBLOCKS_API_KEY=${FIREBLOCKS_API_KEY}
FIREBLOCKS_NETWORK_TYPE=${FIREBLOCKS_NETWORK_TYPE:-testnet}

CREDENTIAL_ENCRYPTION_KEY=${CREDENTIAL_ENCRYPTION_KEY}

AUTH_ENABLED=${AUTH_ENABLED}
SESSION_SECRET=${SESSION_SECRET}
SESSION_IDLE_TIMEOUT_MINS=${SESSION_IDLE_TIMEOUT_MINS}
BEHIND_REVERSE_PROXY=${BEHIND_REVERSE_PROXY}

REAL_MAIL_TRANSPORT=${REAL_MAIL_TRANSPORT}
REAL_SMTP_HOST=${REAL_SMTP_HOST}
REAL_SMTP_PORT=${REAL_SMTP_PORT}
REAL_SMTP_USER=${REAL_SMTP_USER}
REAL_SMTP_PASS=${REAL_SMTP_PASS}
REAL_SMTP_SECURE=${REAL_SMTP_SECURE}
REAL_EMAIL_FROM_NAME=${REAL_EMAIL_FROM_NAME}
REAL_EMAIL_FROM_ADDRESS=${REAL_EMAIL_FROM_ADDRESS}
GRAPH_TENANT_ID=${GRAPH_TENANT_ID}
GRAPH_CLIENT_ID=${GRAPH_CLIENT_ID}
GRAPH_CLIENT_SECRET=${GRAPH_CLIENT_SECRET}
GRAPH_SENDER_MAILBOX=${GRAPH_SENDER_MAILBOX}

APP_BASE_URL=${APP_BASE_URL}
EOF
chmod 600 "$ENV_FILE"
echo "==> wrote $ENV_FILE"
