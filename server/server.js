/* ============================================================================
 * server/server.js — Render-deployable token backend for the Realtime voice module
 * ----------------------------------------------------------------------------
 * ZERO external dependencies. Native node:http + global fetch (Node >=18).
 * Its ONLY voice job is to mint a short-lived OpenAI session token without ever
 * exposing the raw API key to the browser (VOICE_MODULE_SPEC §3, contract §8).
 *
 * Routes:
 *   GET /api/v02/realtime-token  -> POST openai client_secrets, stream { value } back
 *   GET /api/health              -> { ok, realtimeConfigured, realtimeModel, realtimeVoice }
 *   *                            -> static-serve the project root (one level up) for local dev
 *
 * Key handling: process.env.OPENAI_API_KEY OR request header x-openai-key
 *   (browser BYOK fallback). No key -> 503 with a hint. The dashboard still
 *   works; only voice is disabled.
 *
 * Run directly:  node server/server.js   (listens on PORT || 3000)
 * Importable:    module.exports = { handler, safetyIdentifier, listen, ... }
 *   so server.test.js can exercise the handler without binding a port.
 * ==========================================================================*/
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// ── Config (env with proven defaults) ──────────────────────────────────────
const PORT = process.env.PORT || 3000;
const OPENAI_CLIENT_SECRETS_URL = 'https://api.openai.com/v1/realtime/client_secrets';
const REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime-2';
const REALTIME_VOICE = process.env.OPENAI_REALTIME_VOICE || 'marin';

// Prod/Render origin used when the request origin is not a recognised dev/Pages host.
const PROD_ORIGIN = process.env.PROD_ORIGIN || 'https://damac-valuation.onrender.com';

// The project root we static-serve = one level up from this server/ folder.
const PROJECT_ROOT = path.resolve(__dirname, '..');

// Shared persona + tool schemas (single source of truth with the browser).
// These ride in the token's session config so the model has its tools and the
// English persona from the very first token (VOICE_MODULE_SPEC §3.3).
const REGISTRY = require(path.join(PROJECT_ROOT, 'ui-registry.js'));
const VOICE_SESSION = require(path.join(PROJECT_ROOT, 'voice-session.js'));

// ── Helpers ─────────────────────────────────────────────────────────────────

// Stable, privacy-preserving caller id for OpenAI-Safety-Identifier.
// Deterministic for a given input (sha256 hex) — verified by the test harness.
function safetyIdentifier(req) {
  const fwd = (req && req.headers && req.headers['x-forwarded-for']) || '';
  const remote = (req && req.socket && req.socket.remoteAddress) || '';
  const ip = String(fwd || remote || 'damac-demo');
  return crypto.createHash('sha256').update(ip).digest('hex');
}

// The session config sent to /v1/realtime/client_secrets (VOICE_MODULE_SPEC §3.3).
// CRITICAL: instructions + the full tools array + tool_choice ride HERE so the
// WebRTC session inherits them from the ephemeral token — the model has its tools
// and the English persona from the very first token (this is what makes it work).
function buildSessionConfig() {
  return {
    session: {
      type: 'realtime',
      model: REALTIME_MODEL,
      instructions: VOICE_SESSION.buildInstructions(REGISTRY),
      audio: {
        output: { voice: REALTIME_VOICE },
        input: {
          // language:'en' stops Whisper auto-detecting another language from accent.
          transcription: { model: 'gpt-realtime-whisper', language: 'en' },
          turn_detection: {
            type: 'server_vad',      // server-side voice-activity detection
            threshold: 0.5,
            prefix_padding_ms: 300,
            silence_duration_ms: 650 // end-of-turn after 650ms of silence
          }
        }
      },
      tools: VOICE_SESSION.buildTools(REGISTRY),
      tool_choice: 'auto'
    }
  };
}

// Decide which Access-Control-Allow-Origin to reflect. Dev hosts + GitHub Pages
// get their own origin echoed back; everything else falls to the prod origin.
function resolveAllowOrigin(origin) {
  if (!origin) return PROD_ORIGIN;
  try {
    const host = new URL(origin).hostname;
    if (host === 'localhost' || host === '127.0.0.1') return origin;
    if (host.endsWith('.github.io')) return origin;
  } catch (_e) { /* malformed Origin header — fall through */ }
  return PROD_ORIGIN;
}

function applyCors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', resolveAllowOrigin(req.headers.origin));
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-OpenAI-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Vary', 'Origin');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

// ── Route: GET /api/health ──────────────────────────────────────────────────
function handleHealth(req, res) {
  sendJson(res, 200, {
    ok: true,
    realtimeConfigured: !!process.env.OPENAI_API_KEY,
    realtimeModel: REALTIME_MODEL,
    realtimeVoice: REALTIME_VOICE
  });
}

// ── Route: GET /api/v02/realtime-token ──────────────────────────────────────
async function handleRealtimeToken(req, res) {
  const key = process.env.OPENAI_API_KEY || req.headers['x-openai-key'];
  if (!key) {
    sendJson(res, 503, {
      error: 'No OpenAI API key configured.',
      hint: 'set OPENAI_API_KEY in Render dashboard or use the API Key button'
    });
    return;
  }

  try {
    const upstream = await fetch(OPENAI_CLIENT_SECRETS_URL, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'application/json',
        'OpenAI-Safety-Identifier': safetyIdentifier(req)
      },
      body: JSON.stringify(buildSessionConfig())
    });

    // Stream OpenAI's JSON response straight back, unchanged, with its status.
    const text = await upstream.text();
    res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(text);
  } catch (err) {
    sendJson(res, 502, {
      error: 'Failed to reach OpenAI client_secrets endpoint.',
      detail: String((err && err.message) || err)
    });
  }
}

// ── Static file serving (local dev) ─────────────────────────────────────────
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml'
};

function serveStatic(req, res, pathname) {
  // Default to index.html.
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';

  // Resolve inside PROJECT_ROOT and refuse anything that escapes it.
  const target = path.resolve(PROJECT_ROOT, '.' + rel);
  if (target !== PROJECT_ROOT && !target.startsWith(PROJECT_ROOT + path.sep)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  fs.stat(target, function (err, stat) {
    if (err || !stat.isFile()) {
      sendJson(res, 404, { error: 'Not found', path: rel });
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, { 'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(target).pipe(res);
  });
}

// ── Request handler (exported for tests) ────────────────────────────────────
function handler(req, res) {
  applyCors(req, res);

  // Preflight.
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Parse path (ignore query string / host).
  const pathname = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && pathname === '/api/health') {
    return handleHealth(req, res);
  }
  if (req.method === 'GET' && pathname === '/api/v02/realtime-token') {
    return handleRealtimeToken(req, res);
  }

  // Everything else: static dev server.
  if (req.method === 'GET') {
    return serveStatic(req, res, pathname);
  }

  sendJson(res, 405, { error: 'Method not allowed' });
}

// ── Listen (only when run directly) ─────────────────────────────────────────
function listen(port) {
  const p = port || PORT;
  const server = http.createServer(handler);
  server.listen(p, function () {
    const configured = !!process.env.OPENAI_API_KEY;
    // eslint-disable-next-line no-console
    console.log(
      '[damac-valuation] listening on http://localhost:' + p +
      '  (OPENAI_API_KEY ' + (configured ? 'configured' : 'NOT set — voice disabled, dashboard still works') + ')'
    );
  });
  return server;
}

if (require.main === module) {
  listen();
}

module.exports = {
  handler,
  listen,
  safetyIdentifier,
  buildSessionConfig,
  resolveAllowOrigin,
  REALTIME_MODEL,
  REALTIME_VOICE
};
