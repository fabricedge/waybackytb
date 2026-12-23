#!/usr/bin/env bash
# Lê um dotenv no stdin (ex.: `infisical secrets-manager secrets export --env prod --format=dotenv`)
# e faz `wrangler secret put <NAME>` para cada variável na lista permitida.
#
# Uso:
#   infisical secrets-manager secrets export --env prod --format=dotenv 2>/dev/null \
#     | ./scripts/sync-secrets-to-wrangler.sh
set -euo pipefail

ALLOWED=(OPENROUTER_API_KEY STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET ADMIN_PASSWORD)

WRANGLER="/home/koini/.bun/bin/bunx wrangler@4"
cd "$(dirname "$0")/.."

export WRANGLER_HIDE_BANNER=true
count=0
while IFS='=' read -r name value; do
  # pula linhas vazias, comentários e chaves fora da lista permitida
  [[ -z "$name" || "$name" =~ ^# ]] && continue
  if [[ ! " ${ALLOWED[*]} " =~ " $name " ]]; then
    echo "SKIP $name (não permitida)"
    continue
  fi
  printf '%s' "$value" | $WRANGLER secret put "$name"
  count=$((count + 1))
done
echo "OK: $count secrets enviadas para o Worker ytb-wayback"