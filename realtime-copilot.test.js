/* Node sanity check for realtime-copilot.js — minimal browser mocks.
 * Run: node realtime-copilot.test.js
 * Verifies: (a) construction, (b) function_call.done -> onToolCall -> two outbound
 * events, (c) sendText emits the right events. */
'use strict';

var assert = require('assert');

// ── Minimal browser globals ────────────────────────────────────────────────
var sentEvents = [];

function MockDataChannel() {
  this.readyState = 'open';
  this.onopen = null;
  this.onmessage = null;
  this.onerror = null;
}
MockDataChannel.prototype.send = function (str) { sentEvents.push(JSON.parse(str)); };
MockDataChannel.prototype.close = function () { this.readyState = 'closed'; };

function MockTrack() { this.enabled = true; this.stopped = false; }
MockTrack.prototype.stop = function () { this.stopped = true; };

function MockStream() { this._tracks = [new MockTrack()]; }
MockStream.prototype.getTracks = function () { return this._tracks; };
MockStream.prototype.getAudioTracks = function () { return this._tracks; };

var lastDc = null;
function MockRTCPeerConnection() {
  this.ontrack = null;
  this.localDescription = null;
  this.remoteDescription = null;
}
MockRTCPeerConnection.prototype.addTrack = function () {};
MockRTCPeerConnection.prototype.addTransceiver = function () {};
MockRTCPeerConnection.prototype.createDataChannel = function () {
  lastDc = new MockDataChannel();
  return lastDc;
};
MockRTCPeerConnection.prototype.createOffer = function () {
  return Promise.resolve({ type: 'offer', sdp: 'MOCK_OFFER_SDP' });
};
MockRTCPeerConnection.prototype.setLocalDescription = function (d) { this.localDescription = d; return Promise.resolve(); };
MockRTCPeerConnection.prototype.setRemoteDescription = function (d) { this.remoteDescription = d; return Promise.resolve(); };
MockRTCPeerConnection.prototype.close = function () { this.closed = true; };

var appended = [];
global.document = {
  body: { appendChild: function (el) { appended.push(el); el.parentNode = global.document.body; } },
  createElement: function () { return { autoplay: false, srcObject: null, parentNode: null }; }
};
global.document.body.removeChild = function (el) { el.parentNode = null; };

global.RTCPeerConnection = MockRTCPeerConnection;
Object.defineProperty(global, 'navigator', {
  value: { mediaDevices: { getUserMedia: function () { return Promise.resolve(new MockStream()); } } },
  configurable: true, writable: true
});
global.sessionStorage = { getItem: function () { return null; }, setItem: function () {} };

// fetch: token GET returns ephemeral; SDP POST returns answer text.
global.fetch = function (url, opts) {
  if (String(url).indexOf('/v1/realtime/calls') !== -1) {
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve('MOCK_ANSWER_SDP'); } });
  }
  return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({ value: 'ephemeral_secret_123' }); } });
};

// ── Load the module under test ─────────────────────────────────────────────
var RealtimeCopilot = require('./realtime-copilot.js');

// ── Test harness ───────────────────────────────────────────────────────────
var statusLog = [];
var userTranscripts = [];
var assistantTexts = [];
var toolCalls = [];

var copilot = new RealtimeCopilot({
  tokenEndpoint: 'http://localhost/api/v02/realtime-token',
  model: 'gpt-realtime-2',
  voice: 'marin',
  instructions: 'TEST INSTRUCTIONS',
  tools: [{ type: 'function', name: 'run_power_shock' }],
  callbacks: {
    onStatus: function (s) { statusLog.push(s); },
    onUserTranscript: function (t) { userTranscripts.push(t); },
    onAssistantText: function (t, m) { assistantTexts.push({ t: t, final: m.final }); },
    onToolCall: function (name, args) {
      toolCalls.push({ name: name, args: args });
      return Promise.resolve({ type: 'assumption_update', narrative: { headline: 'Power +20%' }, hurdlePass: false });
    }
  }
});

// (a) construction
assert.ok(copilot, '(a) construction works');
assert.strictEqual(copilot.isLive, false, '(a) isLive starts false');

function feed(obj) { lastDc.onmessage({ data: JSON.stringify(obj) }); }

copilot.connect({ textOnly: false }).then(function () {
  // connect resolved
  assert.strictEqual(copilot.isLive, true, 'connect() set isLive true');
  assert.ok(lastDc, 'data channel created');

  // Simulate dc open -> session.update
  lastDc.onopen();
  var sessionUpdate = sentEvents.find(function (e) { return e.type === 'session.update'; });
  assert.ok(sessionUpdate, 'session.update sent on open');
  assert.strictEqual(sessionUpdate.session.tool_choice, 'auto', 'tool_choice auto');
  assert.deepStrictEqual(sessionUpdate.session.tools[0].name, 'run_power_shock', 'tools owned by module');
  assert.ok(statusLog.indexOf('listening') !== -1, 'status listening after open');

  // (b) function_call flow: delta then done
  sentEvents.length = 0;
  feed({ type: 'response.function_call_arguments.delta', call_id: 'call_1', name: 'run_power_shock', delta: '{"pct":' });
  feed({ type: 'response.function_call_arguments.done', call_id: 'call_1', name: 'run_power_shock', arguments: '{"pct":20}' });

  // onToolCall + outbound events resolve on a microtask
  return new Promise(function (r) { setTimeout(r, 0); });
}).then(function () {
  // (b) assertions
  assert.strictEqual(toolCalls.length, 1, '(b) onToolCall fired once');
  assert.strictEqual(toolCalls[0].name, 'run_power_shock', '(b) tool name passed');
  assert.deepStrictEqual(toolCalls[0].args, { pct: 20 }, '(b) args parsed');

  var output = sentEvents.find(function (e) { return e.type === 'conversation.item.create' && e.item.type === 'function_call_output'; });
  assert.ok(output, '(b) function_call_output sent');
  assert.strictEqual(output.item.call_id, 'call_1', '(b) call_id echoed');
  assert.deepStrictEqual(JSON.parse(output.item.output).type, 'assumption_update', '(b) result serialized');

  var respCreate = sentEvents.find(function (e) { return e.type === 'response.create'; });
  assert.ok(respCreate, '(b) response.create sent');
  assert.deepStrictEqual(respCreate.response.modalities, ['audio', 'text'], '(b) modalities set');
  assert.ok(/clears hurdle/.test(respCreate.response.instructions), '(b) narration directive set');
  assert.ok(statusLog.indexOf('speaking') !== -1, '(b) status speaking');

  // Double-execution guard: output_item.done for same call_id must NOT re-fire.
  sentEvents.length = 0;
  feed({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: 'run_power_shock', arguments: '{"pct":20}' } });
  assert.strictEqual(toolCalls.length, 1, '(b) double-execution guarded');

  // (c) sendText
  sentEvents.length = 0;
  userTranscripts.length = 0;
  copilot.sendText('What is the IRR?');
  var msgEvt = sentEvents.find(function (e) { return e.type === 'conversation.item.create' && e.item.type === 'message'; });
  assert.ok(msgEvt, '(c) message item created');
  assert.strictEqual(msgEvt.item.role, 'user', '(c) role user');
  assert.strictEqual(msgEvt.item.content[0].type, 'input_text', '(c) input_text');
  assert.strictEqual(msgEvt.item.content[0].text, 'What is the IRR?', '(c) text passed');
  var respEvt = sentEvents.find(function (e) { return e.type === 'response.create'; });
  assert.ok(respEvt, '(c) response.create sent');
  assert.strictEqual(userTranscripts[0], 'What is the IRR?', '(c) mirrored to onUserTranscript');

  // transcript streaming + finalize sanity
  feed({ type: 'response.text.delta', delta: 'Hello ' });
  feed({ type: 'response.text.delta', delta: 'CFO' });
  feed({ type: 'response.text.done', text: 'Hello CFO.' });
  assert.ok(assistantTexts.some(function (a) { return a.final === false; }), 'streaming deltas delivered');
  assert.ok(assistantTexts.some(function (a) { return a.final === true && a.t === 'Hello CFO.'; }), 'final text delivered');

  // stop() cleanup
  copilot.stop();
  assert.strictEqual(copilot.isLive, false, 'stop() clears isLive');
  assert.strictEqual(statusLog[statusLog.length - 1], 'closed', 'stop() status closed');

  console.log('ALL TESTS PASSED');
}).catch(function (err) {
  console.error('TEST FAILED:', err && err.message);
  console.error(err);
  process.exit(1);
});
