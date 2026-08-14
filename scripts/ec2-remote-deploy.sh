#!/usr/bin/env bash
# Runs on the Dev EC2 host via SSM (invoked by GitLab deploy job).
# Required env: AWS_DEFAULT_REGION, ECR_REGISTRY, IMAGE_URI, FIREBLOCKS_PRIVATE_KEY_SECRET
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

docker compose up -d
/opt/app/scripts/db-migrate.sh
docker compose ps

# Verify key is visible inside the app container via the volume mount
CID="$(docker compose ps -q app)"
docker exec "$CID" test -s /app/auth/fireblocks_secret.key
docker exec "$CID" head -1 /app/auth/fireblocks_secret.key

echo fireblocks_key_ok
echo "migration_files:$(ls /opt/app/docker/migrations/*.sql 2>/dev/null | wc -l | tr -d ' ')"
echo "deploy_ok"
