# Voice Module — Interface Contract (FROZEN for Phase 1)

All Phase 1 agents (A: calc, B: realtime, C: backend, D: UI wiring) build against this. Do not change
signatures without updating this file. File locations are the working dir today; they ship inside
`src/apps/valuationiq/` of the master repo (backend under a sibling `server/`).

The **invariant**: the LLM never computes a number. It picks *which* tool + *what* args; our client
runs the deterministic handler; the dispatcher writes state + re-renders; we send the result back; the
model narrates. Every figure originates in `valuation-model.js`.

---

## 1. Files & globals
| File | Global it exposes | Loaded by |
|---|---|---|
| `ui-registry.js` | `window.UI_REGISTRY` (alias `window.SURFACES`) | `<script src>` in `index.html` before everything |
| `valuation-model.js` | `window.ValuationModel` | `<script src>` |
| `realtime-copilot.js` | `window.RealtimeCopilot` (class) | `<script src>` |
| `config.js` | `window.VALUATION_CONFIG` | `<script src>` (or ES import) |
| `support.js` | DC runtime (existing) | existing |

All are plain browser scripts (no bundler). Each also guards `module.exports` for Node tests.

---

## 2. `config.js`  (Agent C)
```js
window.VALUATION_CONFIG = {
  // "" on localhost (same-origin to the dev server); Render URL otherwise.
  API_BASE: (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
    ? '' : 'https://damac-valuation.onrender.com',
  get tokenEndpoint() { return this.API_BASE + '/api/v02/realtime-token'; },
  model: 'gpt-realtime-2',
  voice: 'marin'
};
```
A consumer may override `window.VALUATION_CONFIG.tokenEndpoint` before boot (master-app injection).

---

## 3. `valuation-model.js`  (Agent A)
Pure functions, no DOM. Levers come from `UI_REGISTRY.levers[*].modelKey`.

```
ValuationModel.baseAssumptions(caseId) -> { utilizationRamp:[..], terminalUtil, revenuePerMW,
    escalation, pue, powerCost, powerEscalation, constructionPerMW, fixedOpex, variableOpexPct,
    debtRatio, costOfDebt, costOfEquity, wacc, terminalGrowth, exitMultiple, hurdleRate, capacityMW }

ValuationModel.computeValuation(caseId, overrides) -> {
  evMid, evLo, evHi,          // Enterprise Value, $B (band = ±~5%)
  evPerMW,                    // $M per MW
  projIRR, equityIRR,         // %, e.g. 15.8
  npv,                        // $M signed (project NPV at WACC)
  moic,                       // x
  paybackYrs,                 // years
  hurdlePass,                 // boolean: projIRR >= hurdleRate
  hurdleSpreadPp,             // projIRR - hurdleRate, in pp
  forecast: { cols:[...], revenue:[...], ebitda:[...], fcf:[...] }  // for cashflow tool
}

ValuationModel.describeDelta(before, after, hurdleRate) -> {
  type:'assumption_update',
  narrative: { headline, detail },         // boardroom text the model reads aloud
  changed: [ { metric:'Project IRR', from:'15.8%', to:'14.0%', dir:'down' }, ... ],
  hurdle: { rate:'10.0%', pass:true, spreadPp:'+4.0pp' },
  suggestedFollowUps: [ '...', '...' ]
}
```
Calibration requirement: `computeValuation(caseId, {})` (no overrides) must reproduce the current
`CASES[caseId]` headline numbers (dubaiAI: evMid 6.4, projIRR 15.8, equityIRR 18.6, npv +920).
Power-shock check: `+20%` on `powerCost` should move dubaiAI ≈ EV 6.4→5.2B, projIRR 15.8→11.2%.
Provide `valuation-model.test.js` (Node) asserting both.

`capacityMW` per case: dubaiAI 500, dubaiDC01 250, riyadh 400, jeddah 120.

---

## 4. `realtime-copilot.js`  (Agent B)
```js
const copilot = new RealtimeCopilot({
  tokenEndpoint, model, voice,           // from VALUATION_CONFIG
  instructions,                          // string (persona + registry summary), see §7
  tools,                                 // array of OpenAI tool schemas, see §6
  callbacks: {
    onStatus(state),                     // 'idle'|'connecting'|'listening'|'thinking'|'speaking'|'error'|'closed'
    onUserTranscript(text),              // final CFO transcript
    onAssistantText(text, { final }),    // streaming assistant text (last ~220 chars)
    onToolCall(name, args) -> resultObj  // SYNC or Promise; must return the result object to send back
  }
});

copilot.connect({ textOnly:false })      // mic+audio; textOnly:true = data-channel only (chat box, no mic)
copilot.sendText(text)                   // inject a text turn (chat box) — same tools/session
copilot.mute() / copilot.unmute()
copilot.stop()                           // close pc/dc, stop tracks
copilot.isLive                           // boolean
```
Implements spec §2 exactly: GET token → `RTCPeerConnection` → mic track + `<audio autoplay>` →
`createDataChannel('oai-events')` → SDP offer → `POST {API}/v1/realtime/calls` (Bearer ephemeral,
`Content-Type: application/sdp`) → setRemoteDescription. On `dc.open`, send a `session.update` with
`{ instructions, tools, tool_choice:'auto' }` (this is how the module owns its tools regardless of
what the token route set). Inbound events: input-audio-transcription.completed → onUserTranscript;
response.audio_transcript.delta / response.text.delta → onAssistantText; function_call_arguments.delta
→ accumulate by call_id; function_call_arguments.done / output_item.done(function_call) → call
onToolCall, then send `conversation.item.create`(function_call_output, JSON.stringify(result)) +
`response.create`(modalities:['audio','text'], instructions: per-tool narration directive §7).
Token extraction tolerant: `payload.value || payload.client_secret?.value || payload.client_secret || payload.secret`.

---

## 5. `index.html` wiring  (Agent D)
New `this.state` fields (added near [:1475]):
`assumptionsByCase:{}`, `kpiBaseline:null`, `voiceStatus:'idle'`, `realtimeAvailable:false`,
`lastToolResult:null`, `followUps:[]`, `forecast:null`, `footballField:null`, `sensitivity:null`,
`waccStack:null`, `risks:null`, `capitalStructure:null`, `committeeSummary:null`, `preferences:{hurdleRate:10}`.

Methods D provides:
- `applyToolResult(result)` — the dispatcher. Looks up `UI_REGISTRY.resultRouting[result.type]`,
  `setState` the slice, `setScreen` the destination (or the screen from args for navigation),
  scrolls/flashes the anchor, updates KPI baseline/delta, sets `followUps`. Mirrors spec §6.
- `act*` action methods (shared by scripted demo and voice tools): `actNavigate(screenId)`,
  `actShowSurface(surfaceId)`, `actSelectCase(id)`, `actChangeAssumption(leverId,value)`,
  `actPowerShock(pct)`, `actApplyRiyadhRamp()`, `actSetHurdle(rate)`, `actGenerateIC()`,
  `actOptimizeFinancing()`, `actRetrieveLand()`, `actCreateCase(opts)`.
- `onCopilotToolCall(name,args)` — maps a tool name to the act*/handler, returns the result object.
- `computedCase(id)` = `ValuationModel.computeValuation(id, this.state.assumptionsByCase[id]||{})`;
  `studioVals`/`caseSummaryVals` read from it (defaults unchanged).
- `startVoice()` rewritten to lazily build `RealtimeCopilot` and connect; chat box → `sendText`.

`index.html` must keep a literal `</body>` (the master build injects a postMessage hook there).

---

## 6. Tool catalogue (MVP) — schemas sent via `session.update`
Built by a helper `buildTools(UI_REGISTRY)` (Agent D owns; B consumes). Names + args:

| Tool | Args (JSON schema) | Result `type` | Handler (act*) |
|---|---|---|---|
| `navigate` | `screen_id`: enum `UI_REGISTRY.screenIds()` | `navigation` | actNavigate |
| `show_surface` | `surface_id`: enum `UI_REGISTRY.surfaceIds()` | `navigation` | actShowSurface |
| `select_case` | `case_id`: enum cases | `navigation` | actSelectCase |
| `get_valuation` | `case_id?` | `valuation_read` | computedCase (read-only) |
| `get_screen_state` | `screen_id` | `valuation_read` | read surfaces on screen |
| `list_assumptions` | `case_id?` | `valuation_read` | levers + current values |
| `change_assumption` | `lever_id`: enum `UI_REGISTRY.leverIds()`, `value`: number | `assumption_update` | actChangeAssumption |
| `run_power_shock` | `pct`: number (e.g. 20) | `assumption_update` | actPowerShock |
| `apply_riyadh_ramp` | — | `assumption_update` | actApplyRiyadhRamp |
| `set_hurdle_rate` | `rate`: number | `preference` | actSetHurdle |
| `generate_ic_pack` | — | `committee_summary` | actGenerateIC |
| `build_capital_structure` | `debtPct?`: number | `capital_structure` | actOptimizeFinancing |
| `retrieve_land_docs` | — | `document` | actRetrieveLand |
| `create_investment_case` | `name?`, `location?`, `template_from?` | `case_created` | actCreateCase |

Every result object: `{ type, narrative:{headline,detail?}, suggestedFollowUps?:[], ...payload }`.
Read tools return `{ type:'valuation_read', ...values, narrative }` and cause no UI mutation.

---

## 7. Persona / instructions (Agent C builds string; B sends it)
Base on VOICE_MODULE_SPEC §4, adapted:
- "You are DAMAC's CFO valuation co-pilot for a board-level data-center investment demo. Operate like a
  senior valuation/FP&A/risk partner speaking to the CFO."
- The invariant: never invent numbers — for any IRR/EV/NPV/assumption/scenario question, call a tool.
- Use the registry map: append `UI_REGISTRY.summaryForPrompt()` so the model knows screens/levers/KPIs.
- Boardroom language; figures in USD millions/billions; after every tool result state what changed,
  whether the hurdle is cleared, the top dependency, and one suggested drill-down.
- Per-`response.create` narration directive (after each tool call): "Use the tool output to answer the
  CFO crisply. Mention the dashboard was updated, whether the case clears hurdle, the top dependency,
  and one suggested drill-down."

---

## 8. Backend `server/server.js`  (Agent C) — spec §3
- `GET /api/v02/realtime-token` → POST `https://api.openai.com/v1/realtime/client_secrets` with
  `{ session:{ type:'realtime', model, audio:{ output:{voice}, input:{ transcription:{model:'gpt-realtime-whisper'},
  turn_detection:{ type:'server_vad', threshold:0.5, prefix_padding_ms:300, silence_duration_ms:650 } } } } }`,
  header `OpenAI-Safety-Identifier: sha256(ip||'damac-demo')`; stream `{ value }` back. 503 if no key.
- `GET /api/health` → `{ ok, realtimeConfigured: !!OPENAI_API_KEY, realtimeModel, realtimeVoice }`.
- CORS: allow `*.github.io`, `localhost`, `127.0.0.1`; allow header `X-OpenAI-Key` (browser BYOK fallback).
- Key: `process.env.OPENAI_API_KEY` or `X-OpenAI-Key` header. Static-serve the folder for local dev.
- `render.yaml` (web service, `node server/server.js`, env `OPENAI_API_KEY` set in dashboard),
  `.env.example`, `README-realtime.md`.
