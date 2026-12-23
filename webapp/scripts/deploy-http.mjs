#!/usr/bin/env node
// Deploy total do worker ytb-wayback + D1 + DNS + rota via REST API do Cloudflare.
//
// Uso:
//   export CLOUDFLARE_API_TOKEN=...          # token com perms: Workers, D1, DNS (zona elafi.store)
//   export CLOUDFLARE_ACCOUNT_ID=db5592e7ad31952131740d5cb965333c
//   export ZONE_ID=2c12fcf9e13294b5d89ea052658cfded
//   export OPENROUTER_API_KEY=sk-or-...
//   export STRIPE_SECRET_KEY=sk_test_...
//   export STRIPE_WEBHOOK_SECRET=whsec_...
//   export ADMIN_PASSWORD=...
//   node webapp/scripts/deploy-http.mjs
//
// Também aceita argumentos de linha de comando: --openrouter=... --stripe=... \
//   --webhook-secret=... --admin-password=...
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = readFileSync(join(__dirname, '..', 'src', 'index.js'), 'utf8');

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const ZONE = process.env.ZONE_ID;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;

function arg(name) {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.split('=').slice(1).join('=') : process.env[name.toUpperCase().replace(/-/g, '_')];
}

const secrets = {
  OPENROUTER_API_KEY: arg('openrouter'),
  STRIPE_SECRET_KEY: arg('stripe'),
  STRIPE_WEBHOOK_SECRET: arg('webhook-secret'),
  ADMIN_PASSWORD: arg('admin-password'),
};
for (const [k, v] of Object.entries(secrets)) {
  if (!v) console.warn(`[aviso] ${k} não definida — o endpoint correspondente vai responder 503 até configurar.`);
}

const api = async (method, path, body, isForm = false) => {
  const headers = { authorization: `Bearer ${TOKEN}` };
  if (body && !isForm) headers['content-type'] = 'application/json';
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers,
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  if (!res.ok || (j && j.success === false)) {
    throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
  }
  return j ? j.result : null;
};

async function findOrCreateD1() {
  const list = await api('GET', `/accounts/${ACCOUNT}/d1/database`);
  const existing = list.find((d) => d.name === 'ytbwb-db');
  if (existing) return existing.uuid;
  const created = await api('POST', `/accounts/${ACCOUNT}/d1/database`, { name: 'ytbwb-db' });
  console.log('[d1] criado ytbwb-db', created.uuid);
  return created.uuid;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS keys (
  key_id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL,
  name TEXT,
  balance_nano INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id TEXT,
  model TEXT,
  prompt_tokens INTEGER,
  cost_nano INTEGER,
  created_at INTEGER
);
CREATE TABLE IF NOT EXISTS topups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id TEXT,
  stripe_session TEXT UNIQUE,
  amount_nano INTEGER,
  status TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_usage_key ON usage(key_id, created_at);
`;

async function runSchema(dbId) {
  const r = await api('POST', `/accounts/${ACCOUNT}/d1/database/${dbId}/query`, { sql: SCHEMA });
  console.log('[d1] schema ok');
  return r;
}

async function uploadWorker(dbId) {
  const bindings = [{ name: 'DB', type: 'd1', id: dbId }];
  for (const [name, value] of Object.entries(secrets)) {
    if (value) bindings.push({ name, type: 'secret_text', text: value });
  }
  const metadata = JSON.stringify({
    main_module: 'worker.js',
    compatibility_date: '2026-12-01',
    bindings,
  });
  const form = new FormData();
  form.append('metadata', new Blob([metadata], { type: 'application/json' }));
  form.append('worker.js', new Blob([SCRIPT], { type: 'application/javascript+module' }), 'worker.js');
  const r = await api('PUT', `/accounts/${ACCOUNT}/workers/scripts/ytb-wayback`, form, true);
  console.log('[worker] upload ok (bindings: DB + ' + Object.keys(secrets).filter((k) => secrets[k]).length + ' secrets)');
  return r;
}

async function setSecrets() {
  // Secrets já vão no metadata do upload (inline, tipo secret_text).
  // Mantido por compatibilidade caso queira definir por fora.
  for (const [name, value] of Object.entries(secrets)) {
    if (!value) { console.log(`[secrets] pulando ${name}`); continue; }
    await api('PUT', `/accounts/${ACCOUNT}/workers/scripts/ytb-wayback/secrets`, { name, text: value, type: 'secret_text' });
    console.log(`[secrets] ${name} definida`);
  }
}

async function ensureDns() {
  const list = await api('GET', `/zones/${ZONE}/dns_records?name=ytbwb.elafi.store`);
  if (list && list.length) { console.log('[dns] ytbwb.elafi.store já existe'); return; }
  await api('POST', `/zones/${ZONE}/dns_records`, {
    type: 'A',
    name: 'ytbwb',
    content: '192.0.2.1',
    proxied: true,
    comment: 'ytb-wayback worker',
    ttl: 1,
  });
  console.log('[dns] registro A ytbwb.elafi.store criado (proxied)');
}

async function ensureRoute() {
  const routes = await api('GET', `/zones/${ZONE}/workers/routes`);
  const existing = (routes || []).find((r) => r.pattern === 'ytbwb.elafi.store/*');
  if (existing) { console.log('[route] já existe'); return; }
  await api('POST', `/zones/${ZONE}/workers/routes`, { pattern: 'ytbwb.elafi.store/*', script: 'ytb-wayback' });
  console.log('[route] ytbwb.elafi.store/* -> ytb-wayback');
}

if (!TOKEN || !ACCOUNT) {
  console.error('Faltam CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID');
  process.exit(1);
}
if (!ZONE) {
  console.error('Falta ZONE_ID');
  process.exit(1);
}

const dbId = await findOrCreateD1();
await runSchema(dbId);
await uploadWorker(dbId); // secrets vão inline no metadata (evita o bug do PUT /secrets que apaga bindings)
await ensureRoute();
try {
  await ensureDns();
} catch (e) {
  console.warn('[dns] não criado (token sem permissão de DNS):', String(e.message || e).slice(0, 160));
  console.warn('[dns] opcional: criar registro A/AAAA ytmb "ytbwb" proxied no painel, ou aguardar MCP. A rota Worker já atende o domínio.');
}
console.log('\nDeploy complete! Teste:');
console.log('  curl -s https://ytbwb.elafi.store/v1/models');
console.log('  curl -s https://ytbwb.elafi.store/');
