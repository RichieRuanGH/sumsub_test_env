#!/usr/bin/env bash
# Runs on the Dev EC2 host via SSM (invoked by GitLab deploy job).
# Required env: AWS_DEFAULT_REGION, ECR_REGISTRY, IMAGE_URI, FIREBLOCKS_PRIVATE_KEY_SECRET
# Optional: CADDY_DOMAIN (default middle.fabcarlos.work), CADDY_VERSION,
#   CADDY_ORIGIN_CERT_SECRET / CADDY_ORIGIN_KEY_SECRET (Cloudflare Origin CA PEMs in Secrets Manager)
set -euo pipefail

: "${AWS_DEFAULT_REGION:?}"
: "${ECR_REGISTRY:?}"
: "${IMAGE_URI:?}"
: "${FIREBLOCKS_PRIVATE_KEY_SECRET:?}"

SECRET_PREFIX="${SECRET_PREFIX:-travel-rule-middle/dev}"
APP_PORT="${APP_PORT:-3000}"
PROJECT="${PROJECT:-travel-rule-middle}"

cd /opt/app
# auth must be writable: UI "添加 Workspace" writes fireblocks_secret_<id>.key there.
# config persists fireblocks-workspaces.json across container recreate.
mkdir -p /opt/app/auth /opt/app/config /opt/app/docker /opt/app/scripts

aws ecr get-login-password --region "$AWS_DEFAULT_REGION" \
  | docker login --username AWS --password-stdin "$ECR_REGISTRY"

aws secretsmanager get-secret-value \
  --region "$AWS_DEFAULT_REGION" \
  --secret-id "$FIREBLOCKS_PRIVATE_KEY_SECRET" \
  --query SecretString \
  --output text > /opt/app/auth/fireblocks_secret.key
chmod 600 /opt/app/auth/fireblocks_secret.key
test -s /opt/app/auth/fireblocks_secret.key

docker compose pull

TEMP_CID="$(docker create "${IMAGE_URI}:latest")"
docker cp "$TEMP_CID:/app/docker/." /opt/app/docker/
docker cp "$TEMP_CID:/app/scripts/db-migrate.sh" /opt/app/scripts/db-migrate.sh
docker cp "$TEMP_CID:/app/scripts/render-env-from-secrets.sh" /opt/app/scripts/render-env-from-secrets.sh
docker cp "$TEMP_CID:/app/scripts/ec2-remote-deploy.sh" /opt/app/scripts/ec2-remote-deploy.sh || true
docker rm "$TEMP_CID"
chmod +x /opt/app/scripts/db-migrate.sh /opt/app/scripts/render-env-from-secrets.sh

# Rebuild .env from Secrets Manager every deploy
export AWS_DEFAULT_REGION SECRET_PREFIX APP_PORT
/opt/app/scripts/render-env-from-secrets.sh

# Ensure compose mounts host auth/ into the container (legacy compose files omit this).
DB_PASSWORD="$(aws secretsmanager get-secret-value \
  --region "$AWS_DEFAULT_REGION" \
  --secret-id "${SECRET_PREFIX}/db-password" \
  --query SecretString --output text)"
cat > /opt/app/docker-compose.yml <<EOF
services:
  app:
    image: ${IMAGE_URI}:latest
    container_name: ${PROJECT}-app
    restart: unless-stopped
    ports:
      - "${APP_PORT}:${APP_PORT}"
    env_file:
      - .env
    volumes:
      - /opt/app/auth:/app/auth
      - /opt/app/config:/app/config
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:${APP_PORT}/health"]
      interval: 30s
      timeout: 10s
      retries: 3

  postgres:
    image: postgres:15-alpine
    container_name: ${PROJECT}-postgres
    restart: unless-stopped
    environment:
      - POSTGRES_USER=sumsub_user
      - POSTGRES_PASSWORD=${DB_PASSWORD}
      - POSTGRES_DB=sumsub_testdb
    volumes:
      - postgres_data:/var/lib/postgresql/data
      - /opt/app/docker:/docker-entrypoint-initdb.d:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U sumsub_user -d sumsub_testdb"]
      interval: 10s
      timeout: 5s
      retries: 5

  redis:
    image: redis:7-alpine
    container_name: ${PROJECT}-redis
    restart: unless-stopped
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 5s
      retries: 5

volumes:
  postgres_data:
  redis_data:
EOF

docker compose up -d </dev/null
/opt/app/scripts/db-migrate.sh
docker compose ps </dev/null

# Verify key is visible inside the app container via the volume mount
CID="$(docker compose ps -q app </dev/null)"
docker exec "$CID" test -s /app/auth/fireblocks_secret.key
docker exec "$CID" head -1 /app/auth/fireblocks_secret.key

# ── Host Caddy (Cloudflare Full: CF HTTPS → origin HTTPS :443 → app :3000) ──
# Uses Cloudflare Origin CA cert/key from Secrets Manager (not public Let's Encrypt).
# Idempotent: install only if missing; rewrite certs/Caddyfile + reload only when changed.
CADDY_DOMAIN="${CADDY_DOMAIN:-middle.fabcarlos.work}"
CADDY_VERSION="${CADDY_VERSION:-2.9.1}"
CADDYFILE=/etc/caddy/Caddyfile
CADDY_CERT_DIR=/etc/caddy/certs
CADDY_ORIGIN_CERT_SECRET="${CADDY_ORIGIN_CERT_SECRET:-${SECRET_PREFIX}/caddy-origin-cert}"
CADDY_ORIGIN_KEY_SECRET="${CADDY_ORIGIN_KEY_SECRET:-${SECRET_PREFIX}/caddy-origin-key}"

if ! command -v caddy >/dev/null 2>&1; then
  echo "==> installing caddy ${CADDY_VERSION}"
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64) CADDY_ARCH=amd64 ;;
    aarch64|arm64) CADDY_ARCH=arm64 ;;
    *) echo "error: unsupported arch for caddy: $ARCH" >&2; exit 1 ;;
  esac
  TMP="$(mktemp -d)"
  curl -fsSL "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/caddy_${CADDY_VERSION}_linux_${CADDY_ARCH}.tar.gz" \
    | tar -xz -C "$TMP" caddy
  install -m 755 "$TMP/caddy" /usr/local/bin/caddy
  rm -rf "$TMP"

  if ! id caddy >/dev/null 2>&1; then
    useradd --system --home /var/lib/caddy --shell /usr/sbin/nologin caddy || true
  fi
  mkdir -p /etc/caddy /var/lib/caddy
  chown -R caddy:caddy /var/lib/caddy 2>/dev/null || true

  cat > /etc/systemd/system/caddy.service <<'UNIT'
[Unit]
Description=Caddy
Documentation=https://caddyserver.com/docs/
After=network.target network-online.target
Requires=network-online.target

[Service]
Type=notify
User=caddy
Group=caddy
ExecStart=/usr/local/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/local/bin/caddy reload --config /etc/caddy/Caddyfile --force
TimeoutStopSec=5s
LimitNOFILE=1048576
PrivateTmp=true
ProtectSystem=full
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
else
  echo "==> caddy already installed: $(caddy version 2>/dev/null || true)"
fi

mkdir -p /etc/caddy "$CADDY_CERT_DIR"
echo "==> fetching Cloudflare Origin cert/key from Secrets Manager"
aws secretsmanager get-secret-value \
  --region "$AWS_DEFAULT_REGION" \
  --secret-id "$CADDY_ORIGIN_CERT_SECRET" \
  --query SecretString --output text > "$CADDY_CERT_DIR/origin.crt"
aws secretsmanager get-secret-value \
  --region "$AWS_DEFAULT_REGION" \
  --secret-id "$CADDY_ORIGIN_KEY_SECRET" \
  --query SecretString --output text > "$CADDY_CERT_DIR/origin.key"
chmod 644 "$CADDY_CERT_DIR/origin.crt"
chmod 600 "$CADDY_CERT_DIR/origin.key"
chown -R caddy:caddy "$CADDY_CERT_DIR"
grep -q "BEGIN CERTIFICATE" "$CADDY_CERT_DIR/origin.crt"
grep -q "PRIVATE KEY" "$CADDY_CERT_DIR/origin.key"

DESIRED_CADDYFILE=$(cat <<EOF
# Cloudflare orange-cloud + Full / Full (strict):
# Visitor HTTPS is terminated at CF; CF re-encrypts to origin :443 using Origin CA cert.
${CADDY_DOMAIN} {
	tls ${CADDY_CERT_DIR}/origin.crt ${CADDY_CERT_DIR}/origin.key
	reverse_proxy 127.0.0.1:${APP_PORT}
}

# Keep :80 for health / accidental Flexible; redirect to HTTPS on origin too.
http://${CADDY_DOMAIN} {
	redir https://{host}{uri} permanent
}
EOF
)

if [ ! -f "$CADDYFILE" ] || ! printf '%s\n' "$DESIRED_CADDYFILE" | diff -q - "$CADDYFILE" >/dev/null 2>&1; then
  echo "==> updating Caddyfile for https://${CADDY_DOMAIN} -> 127.0.0.1:${APP_PORT}"
  printf '%s\n' "$DESIRED_CADDYFILE" > "$CADDYFILE"
  systemctl enable --now caddy
  systemctl reload caddy || systemctl restart caddy
else
  echo "==> Caddyfile unchanged; restart to pick up rotated origin cert if any"
  systemctl enable --now caddy
  systemctl reload caddy || systemctl restart caddy
fi

systemctl is-active --quiet caddy && echo "caddy_ok" || { echo "error: caddy not active" >&2; systemctl status caddy --no-pager || true; journalctl -u caddy -n 30 --no-pager || true; exit 1; }
curl -skI --max-time 5 "https://127.0.0.1/health" -H "Host: ${CADDY_DOMAIN}" | head -n 1 || echo "warn: local https health check failed"

echo fireblocks_key_ok
echo "migration_files:$(ls /opt/app/docker/migrations/*.sql 2>/dev/null | wc -l | tr -d ' ')"
echo "deploy_ok"
