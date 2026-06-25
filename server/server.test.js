/* ============================================================================
 * server/server.test.js — tiny dependency-free smoke tests for server.js
 * ----------------------------------------------------------------------------
 * Exercises the request handler with mock req/res objects. Makes NO real
 * OpenAI calls (the token route only reaches fetch when a key is present, and
 * we deliberately run it with no key set).
 *
 * Run:  node server/server.test.js
 * ==========================================================================*/
'use strict';

const assert = require('node:assert');

// Ensure no key is configured for the 503 path.
delete process.env.OPENAI_API_KEY;

const srv = require('./server.js');

let failures = 0;
function ok(name) { console.log('  ok  - ' + name); }
function fail(name, err) { failures++; console.error('  FAIL - ' + name + '\n         ' + (err && err.stack || err)); }
function test(name, fn) { try { fn(); ok(name); } catch (e) { fail(name, e); } }

// Minimal mock response that captures what the handler wrote.
function mockRes() {
  return {
    statusCode: null,
    headers: {},
    body: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(status, hdrs) { this.statusCode = status; if (hdrs) Object.assign(this.headers, hdrs); },
    end(chunk) { if (chunk) this.body += chunk; this.ended = true; }
  };
}
function mockReq(method, url, headers) {
  return { method, url, headers: headers || {}, socket: { remoteAddress: '203.0.113.7' } };
}

console.log('server.test.js');

// 1) /api/health returns the documented JSON shape.
test('GET /api/health -> 200 with documented shape', function () {
  const req = mockReq('GET', '/api/health');
  const res = mockRes();
  srv.handler(req, res);
  assert.strictEqual(res.statusCode, 200, 'status should be 200');
  const json = JSON.parse(res.body);
  assert.strictEqual(json.ok, true, 'ok:true');
  assert.strictEqual(json.realtimeConfigured, false, 'realtimeConfigured reflects missing key');
  assert.strictEqual(json.realtimeModel, srv.REALTIME_MODEL, 'realtimeModel present');
  assert.strictEqual(json.realtimeVoice, srv.REALTIME_VOICE, 'realtimeVoice present');
});

// 2) /api/v02/realtime-token with NO key -> 503 + hint (no OpenAI call).
test('GET /api/v02/realtime-token with no key -> 503 + hint', function () {
  const req = mockReq('GET', '/api/v02/realtime-token');
  const res = mockRes();
  srv.handler(req, res); // synchronous up to the 503 (no fetch invoked)
  assert.strictEqual(res.statusCode, 503, 'status should be 503');
  const json = JSON.parse(res.body);
  assert.ok(json.error, 'error message present');
  assert.match(json.hint, /Render dashboard|API Key button/i, 'actionable hint present');
});

// 3) safetyIdentifier is a deterministic sha256 hex of the caller ip.
test('safetyIdentifier is deterministic sha256 hex', function () {
  const reqA = mockReq('GET', '/x', { 'x-forwarded-for': '198.51.100.4' });
  const reqB = mockReq('GET', '/y', { 'x-forwarded-for': '198.51.100.4' });
  const a = srv.safetyIdentifier(reqA);
  const b = srv.safetyIdentifier(reqB);
  assert.strictEqual(a, b, 'same input -> same hash');
  assert.match(a, /^[0-9a-f]{64}$/, 'looks like sha256 hex');
  const other = srv.safetyIdentifier(mockReq('GET', '/z', { 'x-forwarded-for': '10.0.0.1' }));
  assert.notStrictEqual(a, other, 'different input -> different hash');
  // Falls back to remoteAddress, then 'damac-demo'.
  const fromSocket = srv.safetyIdentifier({ headers: {}, socket: { remoteAddress: '198.51.100.4' } });
  assert.strictEqual(fromSocket, a, 'x-forwarded-for and remoteAddress hash identically for same ip');
});

// 4) buildSessionConfig matches the verbatim contract shape.
test('buildSessionConfig matches contract §3.3 shape', function () {
  const cfg = srv.buildSessionConfig().session;
  assert.strictEqual(cfg.type, 'realtime');
  assert.strictEqual(cfg.model, srv.REALTIME_MODEL);
  assert.strictEqual(cfg.audio.output.voice, srv.REALTIME_VOICE);
  assert.strictEqual(cfg.audio.input.transcription.model, 'gpt-realtime-whisper');
  const td = cfg.audio.input.turn_detection;
  assert.strictEqual(td.type, 'server_vad');
  assert.strictEqual(td.threshold, 0.5);
  assert.strictEqual(td.prefix_padding_ms, 300);
  assert.strictEqual(td.silence_duration_ms, 650);
});

// 5) CORS origin reflection logic.
test('resolveAllowOrigin reflects dev/Pages, falls back to prod', function () {
  assert.strictEqual(srv.resolveAllowOrigin('http://localhost:3000'), 'http://localhost:3000');
  assert.strictEqual(srv.resolveAllowOrigin('http://127.0.0.1:5500'), 'http://127.0.0.1:5500');
  assert.strictEqual(srv.resolveAllowOrigin('https://acme.github.io'), 'https://acme.github.io');
  assert.match(srv.resolveAllowOrigin('https://evil.example.com'), /onrender\.com$/);
  assert.match(srv.resolveAllowOrigin(undefined), /onrender\.com$/);
});

// 6) Path traversal is blocked.
test('static serve blocks path traversal', function () {
  const req = mockReq('GET', '/../../../../etc/passwd');
  const res = mockRes();
  srv.handler(req, res);
  assert.ok(res.statusCode === 403 || res.statusCode === 404, 'traversal -> 403/404, got ' + res.statusCode);
});

console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILURE(S)');
process.exit(failures === 0 ? 0 : 1);
