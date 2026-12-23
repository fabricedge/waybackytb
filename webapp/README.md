# ytb-wayback web

Web app + API na `ytbwb.elafi.store`: transcrição de vídeos do YouTube preservados no Wayback Machine **e** gateway de embeddings (revenda OpenRouter) com cobrança via Stripe.

## Endpoints

### Transcrição (público)
- `GET /` — UI web
- `GET /api/transcript?video=<id|url>&lang=pt&format=json|txt` — transcrição do Wayback Machine
- `GET /openapi.json` — schema OpenAPI (para ChatGPT Actions/GPT)
- `GET /.well-known/ai-plugin.json` — manifest (compatibilidade)
- `GET /privacy`, `GET /logo.svg`

### Gateway de embeddings (revenda do `qwen/qwen3-embedding-8b`)
- `GET /v1/models` — lista o único modelo exposto, com o preço de revenda (US$ 0,014/1M)
- `POST /v1/embeddings` — OpenAI-compatível. Header `Authorization: Bearer sk-elafi-…`. Só aceita `model = "qwen/qwen3-embedding-8b"`. Debita o saldo da chave (custo OpenRouter × 1,4). Responde `402` se saldo insuficiente.
- `POST /billing/topup` — body `{ amount_dollars, success_url?, cancel_url?, key_id? }`. Com a chave do usuário, cria Checkout Session do Stripe e devolve `{ checkout_url }`. O webhook credita o saldo automaticamente.
- `POST /stripe/webhook` — recebe `checkout.session.completed` e credita saldo (assina com `STRIPE_WEBHOOK_SECRET`).

### Admin
- `GET /admin` — dashboard (login com `ADMIN_PASSWORD`)
- `POST /admin/api/login` — `{ password }` → `{ token }`
- `GET /admin/api/keys`, `POST /admin/api/keys` — listar/criar chaves (a chave completa aparece uma única vez)
- `POST /admin/api/keys/<id>/balance` — `{ delta_dollars }` (dar/reter crédito)
- `POST /admin/api/keys/<id>/enable|disable`
- `GET /admin/api/usage?days=30&key_id=` — uso e faturamento

## Preço

`qwen/qwen3-embedding-8b` custa US$ 0,01/1M tokens no OpenRouter → revenda a **US$ 0,014/1M (×1,4)**. Saldos em D1 (nano-dólares).

## Deploy (Cloudflare Workers)

```sh
cd webapp
npx wrangler@4 login
npx wrangler@4 deploy

# criar banco D1 (pela 1ª vez):
npx wrangler d1 create ytbwb

# secrets (fonte de verdade: Infisical, env `prod`, projeto `waybackytb`):
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put STRIPE_SECRET_KEY
npx wrangler secret put STRIPE_WEBHOOK_SECRET
npx wrangler secret put ADMIN_PASSWORD

# banco: rodar as tabelas (ver src/index.js, seção D1 schema)
```

### Secrets no Infisical (fonte de verdade)

As 4 secrets vivem no Infisical self-hosted (`infisical.elafi.store:8443`, org `orgmek`),
projeto `waybackytb`, ambiente `prod` — a mesma fonte usada nos demais projects do repo.

```sh
# listar (mostra só o nome; valores com --show-values):
infisical secrets-manager secrets get --env prod

# atualizar uma secret e propagar para o Worker:
infisical secrets-manager secrets update STRIPE_SECRET_KEY=sk_live_... --env prod
infisical secrets-manager secrets export --env prod --format=dotenv 2>/dev/null \
  | ./scripts/sync-secrets-to-wrangler.sh
```

Propagar todas as secrets do Infisical para o Worker Cloudflare:

```sh
infisical secrets-manager secrets export --env prod --format=dotenv 2>/dev/null \
  | ./scripts/sync-secrets-to-wrangler.sh
```

O `.infisical.yaml` (raiz do `webapp/`) só guarda o `project-id` — não tem valor de secret — e pode ser versionado.

No painel Cloudflare (zona `elafi.store`):
1. DNS: criar `ytbwb` (A proxied, ex. `192.0.2.1`) — registro específico vence o wildcard `*.elafi.store`.
2. Workers → Routes: adicionar `ytbwb.elafi.store/*` → `ytb-wayback`.

## Stripe

1. Criar conta em https://dashboard.stripe.com (secret key `sk_...`).
2. Developers → Webhooks → Add endpoint: `https://ytbwb.elafi.store/stripe/webhook`, evento `checkout.session.completed`. Copiar o signing secret (`whsec_...`).
3. Colocar as secrets no Worker (acima).

## ChatGPT (Action / GPT) — transcrição

1. Crie um GPT em https://chatgpt.com/gpts/editor
2. Em "Actions" > "Create new action", importe:
   `https://ytbwb.elafi.store/openapi.json`
3. Auth: None. Depois: "Faça um resumo desse vídeo usando ytbwb.elafi.store: https://www.youtube.com/watch?v=VIDEO_ID"
