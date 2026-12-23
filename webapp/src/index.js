const BASE = 'https://web.archive.org';
const UA = 'ytb-wayback-web/0.1 (+https://ytbwb.elafi.store)';

// Bindings de runtime. Em module workers chegam via `env` (2º arg do fetch),
// NÃO como globals. Atribuídos no topo de fetch(); fallback para
// globalThis.* mantém o repro/teste local funcionando.
let DB, ADMIN_PASSWORD, OPENROUTER_API_KEY, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET;

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'Content-Type',
    },
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function textResp(body, status = 200, name = 'transcript.txt') {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-disposition': `attachment; filename="${name}"`,
      'access-control-allow-origin': '*',
    },
  });
}

function extractVideoId(input) {
  if (!input) return null;
  input = input.trim();
  // bare id
  if (/^[A-Za-z0-9_-]{11}$/.test(input)) return input;
  // web archive wrapper
  const mArc = input.match(/web\.archive\.org\/web\/(\d+)[^/]*\/(https?:\/\/.+)/);
  if (mArc) return extractVideoId(mArc[2]);
  try {
    const u = new URL(input);
    if (u.hostname === 'youtu.be') {
      const id = u.pathname.replace(/^\//, '').split('/')[0];
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) return id;
    }
    if (u.hostname.endsWith('youtube.com')) {
      const v = u.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const m = u.pathname.match(/\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
      if (m) return m[1];
    }
  } catch {}
  return null;
}

function decodeHtmlEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/\\n/g, '\n');
}

async function fetchText(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return await r.text();
}

function toReplayUrl(originalUrl, timestamp) {
  // If already a webarchive replay URL, return as-is
  if (originalUrl.includes('web.archive.org/web/')) return originalUrl;
  // ensure absolute
  let u = originalUrl;
  if (u.startsWith('//')) u = 'https:' + u;
  if (u.startsWith('/')) u = 'https://www.youtube.com' + u;
  const ts = timestamp || '2';
  return `${BASE}/web/${ts}id_/${u}`;
}

function extractCaptionTracks(htmlText) {
  // Try to find ytInitialPlayerResponse JSON
  const markers = ['ytInitialPlayerResponse =', 'ytInitialPlayerResponse":', "ytInitialPlayerResponse'"];
  for (const marker of ['ytInitialPlayerResponse = ' , 'var ytInitialPlayerResponse = ']) {
    const idx = htmlText.indexOf(marker);
    if (idx !== -1) {
      const start = htmlText.indexOf('{', idx);
      if (start !== -1) {
        const obj = extractBalancedJson(htmlText, start);
        if (obj) {
          try {
            const j = JSON.parse(obj);
            const tracks = j?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
            if (Array.isArray(tracks) && tracks.length) return { tracks, player: j };
          } catch {}
        }
      }
    }
  }
  // Fallback: regex for captionTracks
  const m = htmlText.match(/"captionTracks"\s*:\s*(\[[\s\S]*?\])\s*[,}]/);
  if (m) {
    try {
      const tracks = JSON.parse(m[1]);
      if (Array.isArray(tracks) && tracks.length) return { tracks, player: null };
    } catch {}
  }
  // Another fallback: look for timedtext URLs directly
  const urls = [];
  const re = /https?:\/\/(?:www\.)?(?:youtube\.com\/api\/timedtext|video\.google\.com\/timedtext)[^"'\s<>]+/g;
  let mm;
  while ((mm = re.exec(htmlText)) !== null) {
    urls.push(decodeHtmlEntities(mm[0]));
  }
  if (urls.length) return { tracks: urls.map(u => ({ baseUrl: u, languageCode: 'unknown' })), player: null };
  return { tracks: [], player: null };
}

function extractBalancedJson(s, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return s.slice(start, i + 1); }
    if (depth > 50) return null; // sanity
  }
  return null;
}

function pickTrack(tracks, langPref) {
  if (!tracks.length) return null;
  const norm = (s) => (s || '').toLowerCase();
  const pref = (langPref || '').toLowerCase();
  if (pref) {
    const exact = tracks.find(t => norm(t.languageCode) === pref || norm(t.vssId).includes('.' + pref));
    if (exact) return exact;
  }
  // prefer manual pt, then en, then any
  const rank = (t) => {
    const l = norm(t.languageCode);
    const isAsr = norm(t.kind) === 'asr' || norm(t.vssId).startsWith('a.');
    let score = 0;
    if (l === 'pt' || l.startsWith('pt-')) score += 100;
    else if (l === 'en' || l.startsWith('en')) score += 80;
    else if (l === 'es' || l.startsWith('es')) score += 60;
    else score += 10;
    if (!isAsr) score += 5;
    return score;
  };
  return tracks.slice().sort((a, b) => rank(b) - rank(a))[0];
}

function parseTranscriptXml(xml) {
  // Handles <text start="0" dur="1.2">Hello</text> format
  const out = [];
  const re = /<text[^>]*start="([^"]*)"[^>]*(?:dur="([^"]*)")?[^>]*>([\s\S]*?)<\/text>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const start = parseFloat(m[1] || '0');
    const dur = parseFloat(m[2] || '0');
    const raw = m[3] || '';
    const content = decodeHtmlEntities(raw.replace(/<[^>]+>/g, '')).trim();
    if (content) out.push({ start, dur, text: content });
  }
  if (out.length) return out;
  // json3 format
  try {
    const j = JSON.parse(xml);
    const events = j.events || [];
    for (const ev of events) {
      const segs = ev.segs || [];
      const t = segs.map(s => s.utf8 || '').join('').replace(/\n/g, ' ').trim();
      if (t) out.push({ start: (ev.tStartMs || 0) / 1000, dur: (ev.dDurationMs || 0) / 1000, text: t });
    }
  } catch {}
  return out;
}

function formatTime(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  return `${m}:${String(s).padStart(2,'0')}`;
}

function toPlainText(cues) {
  return cues.map(c => c.text).join(' ').replace(/\s+/g, ' ').trim();
}

function toTimestamped(cues) {
  return cues.map(c => `[${formatTime(c.start)}] ${c.text}`).join('\n');
}

async function findTranscriptViaCdx(videoId) {
  // look for timedtext captures for this video
  const queries = [
    `https://www.youtube.com/api/timedtext?v=${videoId}*`,
    `http://video.google.com/timedtext?v=${videoId}*`,
    `https://video.google.com/timedtext?v=${videoId}*`,
  ];
  for (const q of queries) {
    const url = `${BASE}/cdx/search/cdx?url=${encodeURIComponent(q)}&output=json&fl=timestamp,original,statuscode,mimetype&filter=statuscode:200&limit=20`;
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA } });
      if (!r.ok) continue;
      const data = await r.json();
      if (!Array.isArray(data) || data.length < 2) continue;
      // rows: [header, ...]
      const rows = data.slice(1).map(row => ({ timestamp: row[0], original: row[1], statuscode: row[2], mimetype: row[3] }));
      // prefer json3/xml, prefer pt/en
      rows.sort((a, b) => {
        const score = (row) => {
          let s = 0;
          const u = row.original || '';
          if (u.includes('lang=pt')) s += 100;
          else if (u.includes('lang=en')) s += 80;
          if (u.includes('fmt=json3')) s += 5;
          return s;
        };
        return score(b) - score(a);
      });
      return rows[0] || null;
    } catch {}
  }
  return null;
}

async function fetchTranscriptFromUrl(trackUrl, timestampHint) {
  const replay = toReplayUrl(trackUrl, timestampHint);
  const body = await fetchText(replay);
  // sometimes wayback wraps; but id_ should give raw
  return parseTranscriptXml(body);
}

function extractMetaFromWatch(htmlText, videoId) {
  const meta = { videoId };
  const og = (prop) => {
    const m = htmlText.match(new RegExp(`<meta[^>]+property=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i'))
      || htmlText.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${prop}["']`, 'i'));
    return m ? decodeHtmlEntities(m[1]) : null;
  };
  meta.title = og('og:title');
  const author = htmlText.match(/<link itemprop="name" content="([^"]+)"/i) || htmlText.match(/"author":"([^"]+)"/);
  if (author) meta.uploader = decodeHtmlEntities(author[1]);
  const dur = htmlText.match(/itemprop="duration" content="([^"]+)"/i);
  if (dur) meta.duration = dur[1];
  const date = htmlText.match(/itemprop="uploadDate" content="([^"]+)"/i);
  if (date) meta.uploadDate = date[1];
  return meta;
}

async function getTranscript(videoId, lang) {
  // 1) Try archived watch page
  const watchUrl = `${BASE}/web/2if_/https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  let watchHtml = null;
  let pageTimestamp = null;
  try {
    const r = await fetch(watchUrl, { headers: { 'user-agent': UA } });
    if (r.ok) {
      watchHtml = await r.text();
      // try to extract timestamp from final url
      const final = r.url || '';
      const tm = final.match(/\/web\/(\d+)/);
      if (tm) pageTimestamp = tm[1];
    }
  } catch {}

  let meta = { videoId };
  let cues = [];
  let source = null;
  let trackUsed = null;

  if (watchHtml) {
    meta = extractMetaFromWatch(watchHtml, videoId);
    const { tracks, player } = extractCaptionTracks(watchHtml);
    if (tracks.length) {
      const chosen = pickTrack(tracks, lang);
      if (chosen && chosen.baseUrl) {
        trackUsed = { languageCode: chosen.languageCode, name: chosen.name?.simpleText || chosen.name?.runs?.[0]?.text || null, kind: chosen.kind || null };
        const baseUrl = decodeHtmlEntities(chosen.baseUrl);
        // try as-is (may already be rewritten by wayback), then try replay
        const candidates = [];
        if (baseUrl.includes('web.archive.org/web/')) candidates.push(baseUrl);
        candidates.push(toReplayUrl(baseUrl, pageTimestamp));
        // also try raw original url form if rewritten oddly
        const origMatch = baseUrl.match(/\/web\/\d+[a-z_]*\/(https?:\/\/.+)/);
        if (origMatch) candidates.push(toReplayUrl(origMatch[1], pageTimestamp));
        for (const u of candidates) {
          try {
            cues = await fetchTranscriptFromUrl(u, pageTimestamp);
            if (cues.length) { source = { type: 'archived_watch_page', url: u }; break; }
          } catch {}
        }
      }
    }
    // Some pages have captions in player response but baseUrl missing scheme
    if (!cues.length && watchHtml) {
      // try to find timedtext url patterns in page
      const re = /(https?:)?\/\/(?:www\.)?youtube\.com\/api\/timedtext[^"'\s<>\\]+/g;
      let mm; const urls = [];
      while ((mm = re.exec(watchHtml)) !== null) {
        let u = mm[0];
        if (u.startsWith('//')) u = 'https:' + u;
        urls.push(decodeHtmlEntities(u.replace(/\\u0026/g, '&')));
      }
      for (const u of urls.slice(0, 5)) {
        try {
          cues = await fetchTranscriptFromUrl(u, pageTimestamp);
          if (cues.length) { source = { type: 'archived_watch_page_timedtext', url: toReplayUrl(u, pageTimestamp) }; break; }
        } catch {}
      }
    }
  }

  // 2) Fallback: CDX lookup for timedtext captures
  if (!cues.length) {
    const row = await findTranscriptViaCdx(videoId);
    if (row) {
      const replay = `${BASE}/web/${row.timestamp}id_/${row.original}`;
      try {
        const body = await fetchText(replay);
        cues = parseTranscriptXml(body);
        if (cues.length) {
          source = { type: 'cdx_timedtext', url: replay, timestamp: row.timestamp };
          // try to infer lang
          const lm = (row.original || '').match(/[?&]lang=([^&]+)/);
          if (lm) trackUsed = { languageCode: decodeURIComponent(lm[1]), name: null, kind: null };
        }
      } catch {}
    }
  }

  // 3) Fallback: try current YouTube timedtext (useful if wayback missing but video exists / or as bonus)
  // We don't do this by default to stay true to "wayback" focus; but we can report.

  return {
    ok: cues.length > 0,
    videoId,
    meta,
    track: trackUsed,
    source,
    cuesCount: cues.length,
    transcript_text: toPlainText(cues),
    transcript_timestamped: toTimestamped(cues),
    cues,
  };
}

const PAGE_HTML = (host) => `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ytb-wayback — transcrição de vídeos arquivados</title>
  <style>
    :root { --bg:#0b0f14; --card:#121821; --muted:#8aa0b2; --fg:#e8eef3; --accent:#6ee7b7; --border:#1f2a36; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial; background:var(--bg); color:var(--fg); }
    .wrap { max-width: 920px; margin: 40px auto; padding: 0 20px; }
    h1 { font-size: 28px; margin: 0 0 6px; }
    h1 span { color: var(--accent); }
    p.lead { color: var(--muted); margin-top:0; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:20px; margin:18px 0; }
    label { display:block; font-size:14px; color:var(--muted); margin-bottom:6px; }
    input[type=text] { width:100%; padding:12px 14px; border-radius:8px; border:1px solid var(--border); background:#0e141c; color:var(--fg); font-size:15px; }
    .row { display:flex; gap:10px; margin-top:12px; flex-wrap:wrap; }
    button, a.btn { background:var(--accent); color:#052016; border:none; padding:11px 16px; border-radius:8px; font-weight:700; cursor:pointer; font-size:14px; text-decoration:none; display:inline-block; }
    button.secondary { background:#1a2430; color:var(--fg); border:1px solid var(--border); }
    button:disabled { opacity:0.6; cursor:wait; }
    pre { white-space:pre-wrap; word-wrap:break-word; background:#0a0f15; border:1px solid var(--border); padding:14px; border-radius:8px; max-height:420px; overflow:auto; font-size:13px; line-height:1.5; }
    .meta { color:var(--muted); font-size:13px; margin-bottom:10px; }
    .meta b { color:var(--fg); }
    .err { color:#fca5a5; }
    code { background:#0a0f15; padding:2px 6px; border-radius:4px; }
    .small { font-size:13px; color:var(--muted); }
    footer { margin:30px 0 10px; color:var(--muted); font-size:12px; }
    footer a { color:var(--accent); }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>ytb-<span>wayback</span></h1>
    <p class="lead">Baixe a transcrição de vídeos do YouTube preservados pelo <a href="https://web.archive.org" style="color:var(--accent)">Wayback Machine</a>.</p>

    <div class="card">
      <label for="url">ID ou URL do vídeo (YouTube ou link do web.archive.org)</label>
      <input id="url" type="text" placeholder="Ex: C1hjsVLcGFc ou https://www.youtube.com/watch?v=..." />
      <div class="row">
        <button id="btn">Buscar transcrição</button>
        <button id="btnTxt" class="secondary">Baixar .txt</button>
      </div>
      <p class="small" style="margin-top:10px">Dica: cole um link arquivado (web.archive.org/web/.../youtube.com/watch?v=...) para fixar o snapshot.</p>
    </div>

    <div class="card" id="result" style="display:none">
      <div class="meta" id="meta"></div>
      <pre id="out"></pre>
    </div>

    <div class="card">
      <h3 style="margin-top:0">Usar com ChatGPT (Action / GPT)</h3>
      <p class="small">Você pode criar um GPT personalizado no ChatGPT e adicionar uma Action apontando para o schema abaixo. Aí dá pra pedir: <code>"faça um resumo desse vídeo usando ytbwb.elafi.store"</code>.</p>
      <p class="small">URL do schema OpenAPI: <code>https://${host}/openapi.json</code></p>
      <p class="small">Endpoint: <code>GET https://${host}/api/transcript?video=VIDEO_ID</code></p>
    </div>

    <div class="card">
      <h3 style="margin-top:0">API de embeddings (revenda via OpenRouter)</h3>
      <p class="small">Endpoint OpenAI-compatível <code>POST /v1/embeddings</code> — modelo <code>qwen/qwen3-embedding-8b</code>, pago (0,014 US$/1M tokens). Precisa de uma chave <code>sk-elafi-…</code>.</p>
      <p class="small">· <a href="/v1/models">GET /v1/models</a> · <a href="/admin">Dashboard admin</a> · <a href="/billing/topup">POST /billing/topup</a></p>
    </div>

    <footer>
      Feito com base no <a href="https://github.com/fabricedge/waybackytb">ytb-wayback</a>. Transcrições vêm de capturas do Wayback Machine.
      · <a href="/openapi.json">OpenAPI</a> · <a href="/privacy">Privacidade</a>
    </footer>
  </div>
  <script>
    const urlInput = document.getElementById('url');
    const btn = document.getElementById('btn');
    const btnTxt = document.getElementById('btnTxt');
    const result = document.getElementById('result');
    const meta = document.getElementById('meta');
    const out = document.getElementById('out');

    async function run(download) {
      const v = urlInput.value.trim();
      if (!v) return;
      btn.disabled = true; btnTxt.disabled = true;
      result.style.display = 'block';
      meta.innerHTML = 'Buscando no Wayback Machine...';
      out.textContent = '';
      try {
        if (download) {
          window.location = '/api/transcript?video=' + encodeURIComponent(v) + '&format=txt';
          meta.innerHTML = 'Download iniciado.';
          return;
        }
        const r = await fetch('/api/transcript?video=' + encodeURIComponent(v));
        const data = await r.json();
        if (!data.ok) {
          meta.innerHTML = '<span class="err">Nenhuma transcrição encontrada para este vídeo no Wayback Machine.</span>';
          out.textContent = JSON.stringify(data, null, 2);
          return;
        }
        const m = data.meta || {};
        meta.innerHTML = '<b>' + (m.title || data.videoId) + '</b>'
          + (m.uploader ? ' · ' + m.uploader : '')
          + (data.track && data.track.languageCode ? ' · idioma: ' + data.track.languageCode : '')
          + ' · ' + data.cuesCount + ' trechos';
        out.textContent = data.transcript_timestamped || data.transcript_text || '(vazio)';
      } catch (e) {
        meta.innerHTML = '<span class="err">Erro: ' + e.message + '</span>';
      } finally {
        btn.disabled = false; btnTxt.disabled = false;
      }
    }
    btn.addEventListener('click', () => run(false));
    btnTxt.addEventListener('click', () => run(true));
    urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(false); });
  </script>
</body>
</html>`;

function openApiSpec(host) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'ytb-wayback transcript',
      description: 'Busca a transcrição de um vídeo do YouTube preservado no Wayback Machine (web.archive.org). Use para obter o texto/legenda de um vídeo arquivado e então resumir ou analisar.',
      version: '1.0.0',
    },
    servers: [{ url: `https://${host}` }],
    paths: {
      '/api/transcript': {
        get: {
          operationId: 'getTranscript',
          summary: 'Obter transcrição de um vídeo arquivado no Wayback Machine',
          description: 'Retorna a transcrição (legendas) de um vídeo do YouTube que foi arquivado pelo Wayback Machine. Aceita um ID de vídeo, uma URL do YouTube ou uma URL do web.archive.org.',
          parameters: [
            {
              name: 'video',
              in: 'query',
              required: true,
              description: 'ID do vídeo do YouTube, URL do YouTube, ou URL do web.archive.org',
              schema: { type: 'string' },
            },
            {
              name: 'lang',
              in: 'query',
              required: false,
              description: 'Código de idioma preferido (ex: pt, en)',
              schema: { type: 'string' },
            },
            {
              name: 'format',
              in: 'query',
              required: false,
              description: 'Formato de resposta: json (padrão) ou text',
              schema: { type: 'string', enum: ['json', 'text'] },
            }
          ],
          responses: {
            '200': {
              description: 'Transcrição encontrada (ou resultado da busca)',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean' },
                      videoId: { type: 'string' },
                      meta: { type: 'object', properties: { title: { type: 'string' }, uploader: { type: 'string' } } },
                      track: { type: 'object' },
                      source: { type: 'object' },
                      cuesCount: { type: 'integer' },
                      transcript_text: { type: 'string', description: 'Transcrição em texto corrido' },
                      transcript_timestamped: { type: 'string', description: 'Transcrição com timestamps' },
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  };
}

function pluginManifest(host) {
  return {
    schema_version: 'v1',
    name_for_human: 'YTB Wayback Transcript',
    name_for_model: 'ytb_wayback_transcript',
    description_for_human: 'Pega a transcrição de vídeos do YouTube preservados no Wayback Machine.',
    description_for_model: 'Use this to fetch the transcript/captions of a YouTube video that was archived by the Wayback Machine. Provide a YouTube video ID, a YouTube URL, or a web.archive.org URL. The tool returns transcript_text (plain) and transcript_timestamped. Use it when the user asks to summarize or analyze an archived YouTube video.',
    auth: { type: 'none' },
    api: { type: 'openapi', url: `https://${host}/openapi.json` },
    logo_url: `https://${host}/logo.svg`,
    contact_email: 'support@elafi.store',
    legal_info_url: `https://${host}/privacy`,
  };
}

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0b0f14"/><text x="32" y="38" font-size="28" text-anchor="middle" fill="#6ee7b7" font-family="Arial, sans-serif" font-weight="700">YT</text></svg>`;

// ===========================================================================
// Gateway de embeddings (revenda OpenRouter) + billing Stripe + dashboard
// Sempre que o usuário "deve" 1.4x o preço do OpenRouter ($0.01/1M) => $0.014/1M
// ===========================================================================
const ALLOWED_MODEL = 'qwen/qwen3-embedding-8b';
const CHARGE_NANO_PER_TOKEN = 14; // 14 nanos-dólares por token (0.014 US$ / 1M tokens)
const DISPLAY_PRICE_PER_M = '0.014'; // exibido em /v1/models

const enc = new TextEncoder();
const b64url = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
const b64urlDecode = (s) => {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return atob(s);
};

async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function generateUserKey() {
  const r16 = () => Array.from(crypto.getRandomValues(new Uint8Array(16)));
  const keyId = 'k' + r16().map((b) => b.toString(36)).join('').slice(0, 10);
  const secret = b64url(String.fromCharCode(...r16())) + b64url(String.fromCharCode(...r16()));
  const full = 'sk-elafi-' + keyId + '-' + secret;
  return { keyId, full, hash: await sha256Hex(full) };
}

async function getUserKey(authHeader) {
  const m = (authHeader || '').match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const token = m[1].trim();
  if (!token.startsWith('sk-elafi-')) return null;
  const hash = await sha256Hex(token);
  return await DB.prepare('SELECT * FROM keys WHERE key_hash = ?').bind(hash).first();
}

async function adminCreateToken(adminPassword) {
  const payload = b64url(JSON.stringify({ exp: Date.now() + 12 * 3600e3 }));
  return payload + '.' + await hmacHex(adminPassword, payload);
}

async function adminVerifyToken(token, adminPassword) {
  if (!token || !adminPassword) return false;
  const i = token.indexOf('.');
  if (i < 1) return false;
  const p = token.slice(0, i);
  const sig = token.slice(i + 1);
  if ((await hmacHex(adminPassword, p)) !== sig) return false;
  try {
    const { exp } = JSON.parse(b64urlDecode(p));
    if (exp < Date.now()) return false;
  } catch { return false; }
  return true;
}

function estimateTokens(input) {
  const arr = Array.isArray(input) ? input : [input];
  const chars = arr.reduce((a, s) => a + String(s ?? '').length, 0);
  return Math.max(1, Math.round(chars / 4));
}

async function stripeRequest(path, form) {
  const res = await fetch('https://api.stripe.com/v1' + path, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + STRIPE_SECRET_KEY,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(form).toString(),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, json: body };
}

async function handleModels() {
  return json({
    object: 'list',
    data: [{
      id: ALLOWED_MODEL,
      object: 'model',
      created: 0,
      owned_by: 'qwen',
      pricing: { prompt: DISPLAY_PRICE_PER_M, completion: '0' },
      input_price_per_million: DISPLAY_PRICE_PER_M,
    }],
  });
}

async function handleEmbeddings(request) {
  const key = await getUserKey(request.headers.get('authorization'));
  if (!key) return json({ error: { message: 'API key inválida. Use "Authorization: Bearer sk-elafi-…".' } }, 401);
  if (!key.enabled) return json({ error: { message: 'API key desativada.' } }, 403);
  let body;
  try { body = await request.json(); } catch { return json({ error: { message: 'Body JSON inválido.' } }, 400); }
  const model = body.model || ALLOWED_MODEL;
  if (model !== ALLOWED_MODEL) {
    return json({ error: { message: `Modelo não permitido. Este gateway só aceita "${ALLOWED_MODEL}".` } }, 400);
  }
  if (body.input === undefined || body.input === null || body.input === '') {
    return json({ error: { message: 'Campo "input" é obrigatório.' } }, 400);
  }

  const upstream = await fetch('https://openrouter.ai/api/v1/embeddings', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + OPENROUTER_API_KEY,
      'content-type': 'application/json',
      'x-title': 'ytbwb.elafi.store',
      'http-referer': 'https://ytbwb.elafi.store',
    },
    body: JSON.stringify({ ...body, model: ALLOWED_MODEL }),
  });
  const upstreamText = await upstream.text();
  let upstreamJson = null;
  try { upstreamJson = JSON.parse(upstreamText); } catch {}
  if (!upstream.ok) {
    return json({ ok: false, status: upstream.status, error: upstreamJson || { message: 'OpenRouter respondeu ' + upstream.status } }, upstream.status || 502);
  }

  const promptTokens = Math.round(upstreamJson?.usage?.prompt_tokens ?? estimateTokens(body.input));
  const costNano = Math.max(0, promptTokens * CHARGE_NANO_PER_TOKEN);
  if (costNano > 0) {
    const upd = await DB.prepare('UPDATE keys SET balance_nano = balance_nano - ?1 WHERE key_id = ?2 AND enabled = 1 AND balance_nano >= ?1')
      .bind(costNano, key.key_id).run();
    if (upd.meta.changes === 0) {
      return json({ error: { message: 'Saldo insuficiente. Faça um top-up em POST /billing/topup ou pelo dashboard.' } }, 402);
    }
    try {
      await DB.prepare('INSERT INTO usage (key_id, model, prompt_tokens, cost_nano, created_at) VALUES (?,?,?,?,?)')
        .bind(key.key_id, ALLOWED_MODEL, promptTokens, costNano, Date.now()).run();
    } catch {}
  }
  return new Response(upstreamText, {
    status: 200,
    headers: {
      'content-type': upstream.headers.get('content-type') || 'application/json',
      'x-key-id': key.key_id,
      'x-cost-usd': (costNano / 1e9).toFixed(10),
      'access-control-allow-origin': '*',
    },
  });
}

async function handleTopup(request, host) {
  const auth = request.headers.get('authorization') || '';
  let key = await getUserKey(auth);
  let isAdmin = false;
  if (!key) isAdmin = await adminVerifyToken(auth.replace(/^Bearer\s+/i, ''), ADMIN_PASSWORD);
  let body;
  try { body = await request.json(); } catch { body = {}; }
  const keyId = key ? key.key_id : (body.key_id || '');
  if (!keyId) return json({ error: { message: 'API key inválida.' } }, 401);
  if (isAdmin) {
    const r = await DB.prepare('SELECT key_id FROM keys WHERE key_id = ?').bind(keyId).first();
    if (!r) return json({ error: { message: 'key_id não existe.' } }, 404);
  }
  let dollars = Number(body.amount_dollars != null ? body.amount_dollars : (body.amount_cents || 0) / 100);
  if (!Number.isFinite(dollars) || dollars < 1) {
    return json({ error: { message: 'Informe amount_dollars >= 1 (ex: 10).' } }, 400);
  }
  const amountCents = Math.round(dollars * 100);
  const form = {
    mode: 'payment',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(amountCents),
    'line_items[0][price_data][product_data][name]': 'Créditos ytb-wayback',
    success_url: body.success_url || 'https://' + host + '/admin?paid=1',
    cancel_url: body.cancel_url || 'https://' + host + '/admin',
    client_reference_id: keyId,
    'metadata[key_id]': keyId,
    'metadata[purpose]': 'topup',
    'payment_intent_data[metadata][key_id]': keyId,
  };
  const r = await stripeRequest('/checkout/sessions', form);
  if (r.status >= 400) {
    return json({ error: r.json || { message: 'Falha ao criar sessão no Stripe.' }, status: r.status }, 502);
  }
  return json({ checkout_url: r.json.url, session_id: r.json.id, amount_dollars: amountCents / 100 });
}

async function handleStripeWebhook(request) {
  if (!STRIPE_WEBHOOK_SECRET || !STRIPE_SECRET_KEY) return json({ received: false, error: 'Stripe não configurado.' }, 503);
  const raw = await request.text();
  const sigHeader = request.headers.get('stripe-signature') || '';
  let t = null, v1 = null;
  for (const part of sigHeader.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    if (k === 't') t = v;
    if (k === 'v1') v1 = v;
  }
  if (!t || !v1) return json({ received: false, error: 'Assinatura Stripe inválida.' }, 400);
  const expected = await hmacHex(STRIPE_WEBHOOK_SECRET, t + '.' + raw);
  if (expected !== v1) return json({ received: false, error: 'Assinatura Stripe não confere.' }, 400);
  let event;
  try { event = JSON.parse(raw); } catch { return json({ received: false, error: 'Evento inválido.' }, 400); }

  if (event.type === 'checkout.session.completed') {
    const obj = event.data.object || {};
    const keyId = (obj.metadata && obj.metadata.key_id) || obj.client_reference_id || '';
    const amountNano = Math.round((obj.amount_total || 0) * 1e7); // cents => nano USD
    if (keyId && amountNano > 0) {
      const ins = await DB.prepare('INSERT OR IGNORE INTO topups (key_id, stripe_session, amount_nano, status, created_at) VALUES (?,?,?,?,?)')
        .bind(keyId, obj.id, amountNano, 'completed', Date.now()).run();
      if (ins.meta.changes === 1) {
        await DB.prepare('UPDATE keys SET balance_nano = balance_nano + ? WHERE key_id = ?').bind(amountNano, keyId).run();
      }
    }
  }
  return json({ received: true });
}

async function handleAdminLogin(request) {
  if (!ADMIN_PASSWORD) return json({ error: 'ADMIN_PASSWORD não configurado no worker.' }, 503);
  let body;
  try { body = await request.json(); } catch { body = {}; }
  if (typeof body.password === 'string' && body.password === ADMIN_PASSWORD) {
    return json({ ok: true, token: await adminCreateToken(ADMIN_PASSWORD) });
  }
  return json({ ok: false, error: 'Senha incorreta.' }, 401);
}

async function handleAdminApi(request, url) {
  if (!ADMIN_PASSWORD) return json({ error: 'ADMIN_PASSWORD não configurado no worker.' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!(await adminVerifyToken(token, ADMIN_PASSWORD))) return json({ error: 'Não autorizado.' }, 401);

  const rest = url.pathname.slice('/admin/api/'.length);

  if (rest === 'keys') {
    if (request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { body = {}; }
      const { keyId, full, hash } = await generateUserKey();
      const initial = Math.max(0, Math.round(Number(body.initial_dollars || 0) * 1e9));
      await DB.prepare('INSERT INTO keys (key_id, key_hash, name, balance_nano, enabled, created_at) VALUES (?,?,?,?,1,?)')
        .bind(keyId, hash, String(body.name || keyId), initial, Date.now()).run();
      return json({ ok: true, key_id: keyId, api_key: full, initial_dollars: Number(body.initial_dollars || 0) });
    }
    const rows = await DB.prepare('SELECT key_id, key_hash, name, balance_nano, enabled, created_at FROM keys ORDER BY created_at DESC').all();
    const keys = (rows.results || []).map((k) => ({
      key_id: k.key_id,
      name: k.name,
      balance_dollars: k.balance_nano / 1e9,
      enabled: !!k.enabled,
      created_at: k.created_at,
    }));
    return json({ keys });
  }

  if (rest === 'usage' && request.method === 'GET') {
    const keyId = url.searchParams.get('key_id') || '';
    const days = Number(url.searchParams.get('days') || 30);
    const since = Date.now() - days * 86400e3;
    const st = keyId
      ? DB.prepare('SELECT key_id, model, prompt_tokens, cost_nano, created_at FROM usage WHERE key_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 500').bind(keyId, since)
      : DB.prepare('SELECT key_id, model, prompt_tokens, cost_nano, created_at FROM usage WHERE created_at >= ? ORDER BY created_at DESC LIMIT 500').bind(since);
    const rows = await st.all();
    const total = (rows.results || []).reduce((a, r) => a + (r.cost_nano || 0), 0) / 1e9;
    return json({ total_dollars: total, rows: rows.results });
  }

  const m = rest.match(/^keys\/([^/]+)\/(balance|enable|disable)$/);
  if (m && (request.method === 'POST' || request.method === 'PUT')) {
    const keyId = m[1];
    const action = m[2];
    if (action === 'balance') {
      let body;
      try { body = await request.json(); } catch { body = {}; }
      const delta = Number(body.delta_dollars || 0);
      if (!Number.isFinite(delta)) return json({ error: 'delta_dollars inválido.' }, 400);
      await DB.prepare('UPDATE keys SET balance_nano = balance_nano + ? WHERE key_id = ?').bind(Math.round(delta * 1e9), keyId).run();
      const r2 = await DB.prepare('SELECT balance_nano FROM keys WHERE key_id = ?').bind(keyId).first();
      return json({ ok: true, key_id: keyId, balance_dollars: (r2 ? r2.balance_nano : 0) / 1e9 });
    }
    const enabled = action === 'enable' ? 1 : 0;
    await DB.prepare('UPDATE keys SET enabled = ? WHERE key_id = ?').bind(enabled, keyId).run();
    return json({ ok: true, key_id: keyId, enabled: !!enabled });
  }

  return json({ error: 'Not found', admin: ['GET|POST keys', 'GET usage', 'POST keys/{id}/balance', 'POST keys/{id}/enable|disable'] }, 404);
}

const ADMIN_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>ytbwb · Admin</title>
<style>
:root{--bg:#0b0f14;--card:#121821;--muted:#8aa0b2;--fg:#e8eef3;--accent:#6ee7b7;--border:#1f2a36}
*{box-sizing:border-box}
body{margin:0;font-family:ui-sans-serif,system-ui,Arial;background:var(--bg);color:var(--fg)}
.wrap{max-width:960px;margin:40px auto;padding:0 20px}
h1{font-size:24px}h1 span{color:var(--accent)}
.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:18px;margin:16px 0}
input{width:100%;padding:10px 12px;border-radius:8px;border:1px solid var(--border);background:#0e141c;color:var(--fg);font-size:14px;margin:4px 0 10px}
button{background:var(--accent);color:#052016;border:none;padding:10px 14px;border-radius:8px;font-weight:700;cursor:pointer;font-size:13px;margin-right:6px}
button.sec{background:#1a2430;color:var(--fg);border:1px solid var(--border)}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:8px;border-bottom:1px solid var(--border);vertical-align:top}
.muted{color:var(--muted);font-size:13px}
.err{color:#fca5a5}.ok{color:#6ee7b7}
pre{white-space:pre-wrap;background:#0a0f15;padding:10px;border-radius:8px;font-size:12px;max-height:320px;overflow:auto}
</style>
</head>
<body><div class="wrap">
<h1>ytbwb · <span>Admin</span></h1>
<div class="card" id="login">
  <p class="muted">Senha do administrador</p>
  <input id="pw" type="password" placeholder="Senha"/>
  <button onclick="login()">Entrar</button>
  <p class="err" id="lgErr"></p>
</div>
<div class="card" id="dash" style="display:none">
  <p class="muted">Gateway de embeddings <b>qwen/qwen3-embedding-8b</b> · cobrança <b>0,014 US$/1M tokens</b> (OpenRouter 0,01 x 1,4)</p>
  <h3 style="margin:14px 0 4px">Nova chave</h3>
  <p class="muted">Nome do usuário</p><input id="newName" placeholder="ex: Cliente Fulano"/>
  <p class="muted">Saldo inicial (US$)</p><input id="newBal" type="number" step="0.5" value="10"/>
  <button onclick="createKey()">Criar chave</button>
  <div id="newKeyOut"></div>
</div>
<div class="card" id="dash2" style="display:none">
  <h3 style="margin-top:0">Chaves</h3>
  <table><thead><tr><th>Chave</th><th>Saldo (US$)</th><th>Ações</th></tr></thead><tbody id="keysRows"></tbody></table>
  <p class="muted" style="margin-top:10px">Faturamento (30 dias): <b id="tot"></b> US$
  · <button class="sec" onclick="loadUsage()">ver uso</button></p>
  <pre id="usageOut" style="display:none"></pre>
</div>
</div>
<script>
var tok=null;
function h(){return {authorization:'Bearer '+(tok||''),'content-type':'application/json'}}
async function j(url,opts){opts=opts||{};opts.headers=Object.assign({},h(),opts.headers||{});var r=await fetch(url,opts);return r.json()}
async function login(){var d=await j('/admin/api/login',{method:'POST',body:JSON.stringify({password:document.getElementById('pw').value})});if(d.ok){tok=d.token;sessionStorage.setItem('tok',tok);show();}else{document.getElementById('lgErr').textContent=d.error||'erro'}}
function show(){document.getElementById('login').style.display='none';document.getElementById('dash').style.display='block';document.getElementById('dash2').style.display='block';loadKeys()}
async function loadKeys(){var d=await j('/admin/api/keys');var tb=document.getElementById('keysRows');tb.innerHTML='';(d.keys||[]).forEach(function(k){var tr=document.createElement('tr');var c1=document.createElement('td');c1.innerHTML=k.key_id+'<br><span class="muted">'+(k.name||'')+'</span>';var c2=document.createElement('td');c2.textContent=k.balance_dollars.toFixed(4);var c3=document.createElement('td');var b1=document.createElement('button');b1.className='sec';b1.textContent='top-up';b1.onclick=function(){topup(k.key_id)};var b2=document.createElement('button');b2.className='sec';b2.textContent='+10$';b2.onclick=function(){adjust(k.key_id,10)};var b3=document.createElement('button');b3.className='sec';b3.textContent=k.enabled?'desativar':'ativar';b3.onclick=function(){toggle(k.key_id,!k.enabled)};c3.appendChild(b1);c3.appendChild(b2);c3.appendChild(b3);tr.appendChild(c1);tr.appendChild(c2);tr.appendChild(c3);tb.appendChild(tr)});}
async function createKey(){var d=await j('/admin/api/keys',{method:'POST',body:JSON.stringify({name:document.getElementById('newName').value,initial_dollars:Number(document.getElementById('newBal').value)})});if(d.ok){document.getElementById('newKeyOut').innerHTML='<p class="ok">Chave criada — copie agora (não será mostrada de novo):</p><pre>'+d.api_key+'</pre>';loadKeys()}else{document.getElementById('newKeyOut').innerHTML='<p class="err">'+(d.error||'erro')+'</p>'}}
async function toggle(id,on){await j('/admin/api/keys/'+id+'/'+(on?'enable':'disable'),{method:'POST'});loadKeys()}
async function adjust(id,val){await j('/admin/api/keys/'+id+'/balance',{method:'POST',body:JSON.stringify({delta_dollars:val})});loadKeys()}
async function topup(id){var d=await j('/billing/topup',{method:'POST',body:JSON.stringify({key_id:id,amount_dollars:10,success_url:location.origin+'/admin?paid=1'})});if(d.checkout_url){window.open(d.checkout_url,'_blank')}else{alert(JSON.stringify(d))}}
async function loadUsage(){var d=await j('/admin/api/usage?days=30');document.getElementById('tot').textContent=d.total_dollars.toFixed(4);document.getElementById('usageOut').style.display='block';document.getElementById('usageOut').textContent=JSON.stringify(d.rows||[],null,2)}
var t=sessionStorage.getItem('tok');if(t){tok=t;show()}
</script>
</body></html>`;

export default {
  async fetch(request, env = {}) {
    // Bindings chegam no objeto `env` (module worker), não como globals.
    DB = env.DB ?? globalThis.DB;
    ADMIN_PASSWORD = env.ADMIN_PASSWORD ?? globalThis.ADMIN_PASSWORD;
    OPENROUTER_API_KEY = env.OPENROUTER_API_KEY ?? globalThis.OPENROUTER_API_KEY;
    STRIPE_SECRET_KEY = env.STRIPE_SECRET_KEY ?? globalThis.STRIPE_SECRET_KEY;
    STRIPE_WEBHOOK_SECRET = env.STRIPE_WEBHOOK_SECRET ?? globalThis.STRIPE_WEBHOOK_SECRET;

    const url = new URL(request.url);
    const host = url.host;

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'Content-Type' } });
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      return html(PAGE_HTML(host));
    }
    if (url.pathname === '/openapi.json') {
      return json(openApiSpec(host));
    }
    if (url.pathname === '/.well-known/ai-plugin.json') {
      return json(pluginManifest(host));
    }
    if (url.pathname === '/privacy') {
      return html(`<!doctype html><meta charset="utf-8"><title>Privacidade</title><body style="font-family:system-ui;max-width:700px;margin:40px auto;padding:0 16px"><h1>Privacidade</h1><p>Este serviço recebe um ID/URL de vídeo do YouTube, consulta o Wayback Machine (web.archive.org) para localizar legendas arquivadas e devolve a transcrição. Não armazenamos dados pessoais nem o conteúdo consultado.</p><p>Contato: support@elafi.store</p></body>`);
    }
    if (url.pathname === '/logo.svg') {
      return new Response(LOGO_SVG, { headers: { 'content-type': 'image/svg+xml', 'access-control-allow-origin': '*' } });
    }

    if (url.pathname === '/api/transcript') {
      const videoInput = url.searchParams.get('video') || url.searchParams.get('url') || url.searchParams.get('v') || '';
      const lang = url.searchParams.get('lang') || '';
      const format = url.searchParams.get('format') || 'json';
      const videoId = extractVideoId(videoInput);
      if (!videoId) {
        return json({ ok: false, error: 'Parâmetro "video" inválido. Forneça um ID de vídeo do YouTube, uma URL do YouTube ou uma URL do web.archive.org.' }, 400);
      }
      try {
        const result = await getTranscript(videoId, lang);
        if (format === 'text' || format === 'txt') {
          if (!result.ok) return textResp(`Nenhuma transcrição encontrada para ${videoId} no Wayback Machine.`, 404, `${videoId}.txt`);
          const header = `# ${result.meta?.title || videoId}\n# video: ${videoId}\n# idioma: ${result.track?.languageCode || 'desconhecido'}\n# fonte: ${result.source?.type || 'n/a'}\n\n`;
          return textResp(header + result.transcript_timestamped, 200, `${videoId}.txt`);
        }
        // For ChatGPT Actions keep response compact but useful
        const compact = {
          ok: result.ok,
          videoId: result.videoId,
          title: result.meta?.title || null,
          uploader: result.meta?.uploader || null,
          language: result.track?.languageCode || null,
          source: result.source ? result.source.type : null,
          cuesCount: result.cuesCount,
          transcript_text: result.transcript_text || null,
          transcript_timestamped: result.transcript_timestamped || null,
          message: result.ok ? 'Transcrição encontrada.' : 'Nenhuma transcrição arquivada encontrada no Wayback Machine para este vídeo. Tente outro vídeo ou verifique se o vídeo foi arquivado.',
        };
        return json(compact, result.ok ? 200 : 404);
      } catch (e) {
        return json({ ok: false, error: String(e && e.message || e) }, 500);
      }
    }

    // -- Gateway de embeddings (revenda OpenRouter) --------------------------
    if (url.pathname === '/v1/models' && request.method === 'GET') {
      return handleModels();
    }
    if (url.pathname === '/v1/embeddings') {
      if (request.method !== 'POST') return json({ error: { message: 'Method not allowed.' } }, 405);
      try {
        return await handleEmbeddings(request);
      } catch (e) {
        return json({ error: { message: 'Erro interno: ' + String(e && e.message || e) } }, 500);
      }
    }
    if (url.pathname === '/v1/chat/completions') {
      return json({ error: { message: `Este gateway só expõe o modelo de embeddings ${ALLOWED_MODEL}. Use POST /v1/embeddings.` } }, 400);
    }
    if (url.pathname === '/billing/topup' && request.method === 'POST') {
      try { return await handleTopup(request, host); } catch (e) { return json({ error: { message: 'Erro: ' + String(e && e.message || e) } }, 500); }
    }
    if (url.pathname === '/stripe/webhook' && request.method === 'POST') {
      return await handleStripeWebhook(request);
    }
    // -- Admin ----------------------------------------------------------------
    if (url.pathname === '/admin') {
      return html(ADMIN_HTML);
    }
    if (url.pathname === '/admin/api/login' && request.method === 'POST') {
      return await handleAdminLogin(request);
    }
    if (url.pathname.startsWith('/admin/api/')) {
      return await handleAdminApi(request, url);
    }

    return json({ ok: false, error: 'Not found', routes: ['/', '/api/transcript?video=ID', '/v1/embeddings', '/v1/models', '/billing/topup', '/admin', '/stripe/webhook', '/openapi.json', '/.well-known/ai-plugin.json'] }, 404);
  }
};
