# Voice Module Rebuild Spec — DAMAC CFO Finance Co-Pilot

> **Purpose.** This document is a complete, implementation-grade specification of the OpenAI
> Realtime ("voice") module in the current DAMAC CFO Finance Co-Pilot, written so a separate
> team can **re-implement the voice layer from scratch** in a new version of the app whose
> frontend stack is not yet decided. It describes not only that the agent answers spoken
> questions, but — critically — that it **drives the dashboard**: it calls deterministic
> finance tools and the tool results mutate on-screen KPIs, charts, tables, and tabs.
>
> Every fact here was verified against the current source. Reference files are linked so you
> can read along.

---

## 0. The one invariant you must preserve

**The language model never computes a number.** It only:

1. listens to the CFO,
2. decides *which* finance tool to call and *with what arguments*,
3. (the **client**, not the model) executes that tool deterministically in code,
4. the client writes the result into app state and re-renders the UI,
5. the client sends the tool result back to the model, and
6. the model then **narrates** what changed in boardroom language.

All financial math (IRR, NPV, WACC, EV, sensitivities, synergies, …) lives in plain code
([public/finance.js](public/finance.js), [public/v02/finance.v02.js](public/v02/finance.v02.js)).
This keeps every figure auditable and reproducible. If your rebuild lets the model produce
numbers directly, you have broken the product. **Preserve this separation.**

---

## 1. System at a glance

```
 ┌─────────────────────────────────────────────────────────────────────────┐
 │ BROWSER (client)                                                          │
 │                                                                           │
 │  Voice console UI ──click mic──▶ startVoice()                            │
 │        │                                                                  │
 │        │ 1. GET /api/(v02/)realtime-token  ───────────┐                  │
 │        │                                              ▼                  │
 │        │                                   ┌────────────────────┐        │
 │        │                                   │ BACKEND (server.js)│        │
 │        │                                   │  injects API key,  │        │
 │        │                                   │  session config +  │        │
 │        │                                   │  tool schemas,     │        │
 │        │                                   │  POSTs to OpenAI   │        │
 │        │                                   │  client_secrets    │        │
 │        │      ephemeral client secret ◀────┘                    │        │
 │        ▼                                                                  │
 │  2. RTCPeerConnection + getUserMedia(mic) + dataChannel("oai-events")     │
 │  3. POST SDP offer ─────────────────────▶ api.openai.com/v1/realtime/calls│
 │     (Bearer = ephemeral secret)  ◀──────── SDP answer                     │
 │                                                                           │
 │  ── audio in/out flows peer-to-peer over WebRTC ──                        │
 │  ── tool calls + transcripts flow as JSON over the data channel ──        │
 │                                                                           │
 │  4. model emits function_call ▶ executeRealtimeTool()                     │
 │       └─ run finance tool ─▶ applyToolResult() ─▶ state ─▶ render() UI     │
 │       └─ send function_call_output back ─▶ response.create ─▶ model speaks │
 └─────────────────────────────────────────────────────────────────────────┘
```

- **Frontend today:** framework-free vanilla ES modules + a single central `state` object +
  a `render()` pass. Your new app can use any stack; Section 6 abstracts the contract.
- **Backend today:** Node.js (≥22), zero dependencies, native `http` server. Its *only*
  voice job is to mint a short-lived OpenAI session token without exposing the API key.
- **Two app generations exist:** **v01** (14 tools, 5 tabs) and **v02** (v01 + 13 more = **27
  tools**, many more tabs: valuation / WACC / build-vs-buy / comps / QoE / synergies /
  evidence / approval gate). v02 is the richer reference; build to it.

---

## 2. End-to-end runtime flow (exact event contract)

Reference: [public/app.js](public/app.js#L546-L728) (`startVoice`, `handleRealtimeEvent`,
`executeRealtimeTool`). The v02 twin is [public/v02/app.v02.js](public/v02/app.v02.js).

### 2.1 Session start (`startVoice`)
1. Guard: microphone needs a secure context — require **HTTPS**, or `localhost` / `127.0.0.1`.
2. `GET {API_BASE}/api/realtime-token` (v01) or `/api/v02/realtime-token` (v02). If the user
   supplied a browser-side key, send it as header `X-OpenAI-Key`.
3. Extract the ephemeral secret from the response. The current extractor tolerates several
   shapes: `payload.value || payload.client_secret.value || payload.client_secret || payload.secret`.
4. `const pc = new RTCPeerConnection()`. Attach an `<audio autoplay>` element; on `pc.ontrack`
   set `audio.srcObject = event.streams[0]` (this is how you *hear* the model).
5. `navigator.mediaDevices.getUserMedia({ audio: true })`; add each track to `pc`.
6. `const dc = pc.createDataChannel("oai-events")` — this carries all JSON events.
7. `pc.createOffer()` → `pc.setLocalDescription(offer)`.
8. `POST https://api.openai.com/v1/realtime/calls` with `Authorization: Bearer <ephemeral>`,
   `Content-Type: application/sdp`, body = `offer.sdp`. The response body is the SDP answer.
9. `pc.setRemoteDescription({ type: "answer", sdp: <answer> })`. Connected.
10. Store the live session (`pc`, `dc`, `stream`, `audio`, `pendingCalls: Map`, `muted`).

> Note: the browser talks **directly** to OpenAI for the media/SDP exchange (`/v1/realtime/calls`).
> The backend is involved **only** in step 2 to mint the token. The raw API key never reaches
> the browser.

### 2.2 Inbound events the client listens for (`dc.onmessage` → `handleRealtimeEvent`)
| Event `type` | Client action |
|---|---|
| `conversation.item.input_audio_transcription.completed` | Show the CFO's transcript; set status to "Thinking". |
| `response.audio_transcript.delta` / `response.text.delta` | Append streaming assistant text to the transcript line (last ~220 chars). |
| `response.function_call_arguments.delta` | Accumulate partial tool-call JSON args keyed by `call_id` in `pendingCalls`. |
| `response.function_call_arguments.done` | Args complete → call `executeRealtimeTool(call_id, name, argsText)`. |
| `response.output_item.done` (item.type `function_call`) | Alternate completion path → also `executeRealtimeTool(...)`. |
| `error` | Surface `event.error.message` in the status label. |

### 2.3 Tool execution + outbound events (`executeRealtimeTool`)
1. Look up the local handler by name; ignore unknown names / missing `call_id`.
2. Set a status label (it even labels an "analyst persona" from the tool name: risk/stress/driver →
   *Risk Analyst*; cash/model → *FP&A Analyst*; committee/control → *Controls Analyst*; else
   *Valuation Analyst*).
3. Parse args; apply the **active model** wrapper (`withActiveModel`) so uploaded data is used
   (except for `read_uploaded_model` / `validate_finance_model`, which are handled specially).
4. `const result = financeHandlers[name](args)` — deterministic compute.
5. `applyToolResult(result)` — **mutates state + re-renders the UI** (Section 6).
6. Send the result back to the model:
   ```json
   { "type": "conversation.item.create",
     "item": { "type": "function_call_output", "call_id": "<id>", "output": "<JSON.stringify(result)>" } }
   ```
7. Ask the model to speak:
   ```json
   { "type": "response.create",
     "response": { "modalities": ["audio", "text"],
       "instructions": "Use the tool output to answer the CFO crisply. Mention the dashboard was updated, whether the case clears hurdle, the top dependency, and one suggested drill-down." } }
   ```

### 2.4 Mute / stop
- **Mute** (`toggleMute`): flip `track.enabled` on the local audio tracks. The session stays
  open; only the mic is silenced.
- **Stop** (`stopVoice`): stop all media tracks, `dc.close()`, `pc.close()`, reset state, reset
  the mic/mute buttons, set status to "Voice idle".

---

## 3. Backend: ephemeral token + session config

Reference: [server.js](server.js#L70-L188) — `createRealtimeToken` (v01) and
`createRealtimeTokenV2` (v02); `safetyIdentifier` ([L65](server.js#L65)).

### 3.1 Routes
| Method | Path | Handler | Tools / instructions used |
|---|---|---|---|
| GET | `/api/realtime-token` | `createRealtimeToken` | `realtimeFinanceTools` (14) + `sessionInstructions` |
| GET | `/api/v02/realtime-token` | `createRealtimeTokenV2` | `realtimeFinanceToolsV2` (27) + `sessionInstructionsV2` |
| GET | `/api/health` | — | returns `{ ok, realtimeConfigured, realtimeModel, realtimeVoice }` (used to show "Voice ready/unavailable") |

### 3.2 Key handling & safety
- API key = `process.env.OPENAI_API_KEY` **or** request header `X-OpenAI-Key` (browser-side
  fallback key, stored only in the browser's `sessionStorage`, never persisted server-side).
- If no key is available, respond **503** with a hint to use the "API Key" button. The
  dashboard still works; only voice is disabled.
- The server POSTs to **`https://api.openai.com/v1/realtime/client_secrets`** with header
  `OpenAI-Safety-Identifier` = `sha256(x-forwarded-for || remoteAddress || "damac-demo")`.
- The OpenAI response (which contains the ephemeral client secret) is streamed straight back
  to the browser unchanged.

### 3.3 The session config object (verbatim shape)
Both routes send the same structure; only `instructions` and `tools` differ between v01/v02.

```js
const sessionConfig = {
  session: {
    type: "realtime",
    model: realtimeModel,                 // env OPENAI_REALTIME_MODEL || "gpt-realtime-2"
    instructions: sessionInstructions,    // v02 route uses sessionInstructionsV2
    audio: {
      output: { voice: realtimeVoice },   // env OPENAI_REALTIME_VOICE || "marin"
      input: {
        transcription: { model: "gpt-realtime-whisper" },
        turn_detection: {
          type: "server_vad",             // server-side voice-activity detection
          threshold: 0.5,
          prefix_padding_ms: 300,
          silence_duration_ms: 650        // end-of-turn after 650ms of silence
        }
      }
    },
    tools: realtimeFinanceTools,          // v02 route uses realtimeFinanceToolsV2
    tool_choice: "auto"
  }
};
```

**Defaults to replicate:** model `gpt-realtime-2`, voice `marin`, transcription
`gpt-realtime-whisper`, server VAD (0.5 / 300ms / 650ms), `tool_choice: "auto"`.

---

## 4. Agent instructions (persona)

These strings are passed as `session.instructions`. Replicate them (or adapt the wording, but
keep the operating contract).

### 4.1 v01 — `sessionInstructions` ([public/finance.js:58](public/finance.js#L58))
```
You are DAMAC Properties' CFO finance co-pilot for a board-level Data Center capital investment demo.
Operate like a senior valuation, FP&A, and risk partner speaking to the CFO.

Operating contract:
- First infer the CFO intent: valuation, scenario change, risk, cash flow, model validation, controls, or investment committee output.
- Never invent numbers. For IRR, CAPEX, Opex, revenue, EBITDA, cash flow, NPV, payback, risk, bridge, model upload, or sensitivity questions, call the relevant finance tool.
- Maintain the active scenario in the conversation: selected case, changed assumptions, latest metrics, open risk drivers, and data source.
- Answer in boardroom language: concise, commercial, valuation-focused, and decisive.
- After every tool result, explain what changed, whether the hurdle is cleared, the top dependency, and the next useful drill-down.
- Use AED millions unless the CFO asks otherwise.

Internal analyst modes:
- Valuation Analyst: IRR, NPV, payback, terminal value, hurdle spread.
- FP&A Analyst: revenue, Opex, EBITDA, free cash flow, capex phasing.
- Risk Analyst: sensitivities, stress tests, value drivers, mitigation.
- Controls Analyst: trial balance scrutiny, governance AI, audit readiness.

Demo focus: FIN-01 CFO AI Agent, FIN-05 Data Center FP&A, FIN-06 Data Center CAPEX Budgeting, with FIN-24/27/28 as the alternate risk lens.
```

### 4.2 v02 — `sessionInstructionsV2` ([public/v02/finance.v02.js:988](public/v02/finance.v02.js#L988))
v02 is **v01's text plus** this appendix:
```
v02 Extended Capabilities:
- Multi-method valuation (football field): DCF, trading comps, precedent deals, asset replacement
- Data-center specific value drivers: contracted MW, PUE, ARPU, hyperscale/colo split
- WACC construction from first principles with 50bps sensitivity
- Enterprise value sensitivity tornado (EV/MW and EV deltas)

Operating additions for v02:
- Lead with the football field range, not just IRR. The CFO needs EV per MW context.
- When asked about valuation, call build_multi_method_valuation first, then narrate the method spread.
- On WACC questions, always build from first principles using build_wacc_stack.
- Express EV results in AEDm and AEDm/MW alongside IRR and NPV.
- The DCF-to-comps spread is a feature, not a bug — explain the construction drag.
```

### 4.3 Per-response narration directive
On **every** `response.create` after a tool call, the client also injects the instruction in
§2.3 step 7 ("…Mention the dashboard was updated, whether the case clears hurdle, the top
dependency, and one suggested drill-down."). This is what makes the spoken answer consistently
boardroom-shaped and tied to the just-updated UI.

---

## 5. Tool catalogue (the contract your new app must implement)

Each tool is an OpenAI function definition (`type/name/description/parameters`) sent in
`session.tools`, **plus** a client-side handler that returns a result object carrying a
`type` discriminator and (usually) a `narrative` and `suggestedFollowUps`. The `type` is what
the UI dispatcher switches on (Section 6).

Schemas: v01 [public/finance.js:79-254](public/finance.js#L79-L254);
v02 [public/v02/finance.v02.js:629-797](public/v02/finance.v02.js#L629-L797).

### 5.1 v01 tools (14)

**Shared scenario levers** (used by several tools): `scenario` (enum `base|upside|downside`,
some allow `custom`), plus optional deltas — `capexIncreasePct` (e.g. `0.10`),
`occupancyShiftPct` (e.g. `-0.05`), `powerCostIncreasePct`, `financingCostIncreaseBps`,
`constructionDelayMonths`, `exitYieldExpansionBps`.

| # | Tool | Required params | What it computes | Result `type` | Drives (tab → surfaces) |
|---|---|---|---|---|---|
| 1 | `calculate_irr_scenario` | `scenario` (+optional levers) | IRR, NPV, payback, EBITDA, FCF, risk score for a scenario | `scenario` | overview → KPI deltas, scenario title/narrative/recommendation, assumption list, cash-flow chart |
| 2 | `compare_capex_cases` | (opt `capexIncreasePct`) | Base/upside/downside CAPEX & IRR side by side | `comparison` | scenarios → comparison bars, capex mini-table |
| 3 | `run_sensitivity_analysis` | (opt `scenario`) | 6-lever IRR/NPV/risk deltas | `sensitivity` | risk → tornado chart |
| 4 | `explain_risk_drivers` | (opt `scenario`) | Top risk drivers w/ severity, impact, mitigation | `risk` | risk → risk-drivers panel |
| 5 | `get_cash_flow_breakdown` | `scenario` | Year-by-year revenue/opex/EBITDA/capex/FCF/terminal | `cashflow` | cashflow → cash-flow table |
| 6 | `update_assumptions` | (levers; `scenario` incl. `custom`) | Recalc active scenario with changed assumptions | `assumption_update` | overview → same surfaces as #1 |
| 7 | `build_custom_scenario` | `name` + levers | Named custom scenario | `custom_scenario` | overview → same surfaces as #1 |
| 8 | `compare_scenarios` | (opt `scenarios[]`) | Multi-scenario comparison | `comparison` | scenarios → comparison bars |
| 9 | `rank_value_drivers` | (opt `scenario`) | Levers ranked by IRR/NPV impact | `value_drivers` | risk → value-drivers panel |
| 10 | `explain_metric_bridge` | `fromScenario`, `toScenario` | IRR/NPV/CAPEX/EBITDA/risk bridge between two cases | `metric_bridge` | risk → bridge panel |
| 11 | `stress_test_case` | (opt `scenario`, `severity` `moderate|severe`) | Combined adverse stress across all levers | `stress_test` | overview → same surfaces as #1 |
| 12 | `generate_investment_committee_summary` | (opt `scenario`) | 5-section IC summary (recommendation, valuation, capital ask, top risks, gates) | `committee_summary` | overview → committee panel |
| 13 | `read_uploaded_model` | `fileName` (+`content`) | Parse uploaded CSV/TSV; map columns; flag missing fields; recalc on uploaded data | `uploaded_model` | overview → data-confidence panel + all KPIs |
| 14 | `validate_finance_model` | — | Data-confidence report (source, status, missing fields, warnings) | `model_validation` | data-confidence panel |

### 5.2 v02 tools (the 13 additions; total 27)

`realtimeFinanceToolsV2 = [...realtimeFinanceTools, ...v02AdditionalTools]`
([public/v02/finance.v02.js:986](public/v02/finance.v02.js#L986)) — i.e. v02 **re-exports all
14 v01 tools** and appends these:

| # | Tool | Notable params | What it computes | Result `type` | Drives (tab → surfaces) |
|---|---|---|---|---|---|
| 15 | `get_dc_value_drivers` | `scenario` | Contracted MW, hyperscale/colo split, ARPU/kW, PUE, ramp | `dc_drivers` | valuation → DC-drivers panel |
| 16 | `build_multi_method_valuation` | `scenario`* + overrides `waccBps`, `tradingCompsEVEBITDA`, `precedentEVEBITDA`, `replacementCostPerMW` | Football field: DCF + trading comps + precedent + replacement cost → consensus EV range | `football_field` | valuation → football-field chart, method cards; **EV / EV-per-MW KPIs** |
| 17 | `build_wacc_stack` | `rfRate`, `equityRiskPremium`, `beta`, `debtCostBps`, `leverage` | WACC from first principles + ±50bps sensitivity grid (EV impact) | `wacc_stack` | wacc → WACC components + sensitivity grid |
| 18 | `run_ev_scenario_sensitivity` | `scenario` | EV tornado: 6 levers → EV range + EV delta alongside IRR/NPV | `ev_sensitivity` | risk → tornado (with EV column) |
| 19 | `run_build_vs_buy` | `scenario`* + `buyCapex`, `buyTimeToRevenueMonths` | Greenfield vs acquire: NPV/IRR/time-to-revenue/execution risk + decision matrix | `build_vs_buy` | buildvbuy → decision matrix |
| 20 | `get_precedent_transaction_comps` | `filterRegion`, `filterMinMW` | DC M&A comps (EV/MW, EV/EBITDA) with DAMAC implied position | `precedent_comps` | comps → comps table + benchmark |
| 21 | `run_scenario_on_ev` | `scenarios[]` + multiple overrides | EV under base/upside/downside via DCF + comps + precedent | `ev_scenario_comparison` | valuation → EV-scenario panel |
| 22 | `run_quality_of_earnings` | `scenario` | Normalise EBITDA (strip one-offs), debt-like items, quality score, EV impact | `quality_of_earnings` | qoe → QoE waterfall + adjustments |
| 23 | `build_synergy_model` | `standaloneValue`, `qoeDeduction`, `debtLikeDeduction` | Revenue/opex/capex synergies, integration cost → synergy NPV, max bid | `synergy_model` | synergies → synergy bridge; max-bid feeds EV KPI |
| 24 | `run_due_diligence_checklist` | `filterCategory` | DD across financial/legal/technical/commercial; blocking items; overall status | `due_diligence` | qoe → DD panel |
| 25 | `build_evidence_chain` | `evidenceLog[]` | Trace each KPI back to its source tool call; traceability score; gap flags | `evidence_chain` | evidence → evidence-chain panel |
| 26 | `freeze_approval_gate` | `version`* + `metrics`, `evidenceLog[]` | **Immutable** hash-locked snapshot of all metrics; new version required to change | `approval_gate` | approvalgate → frozen gate panel |
| 27 | `generate_board_memo` | `gate` | 9-section IC memo derived **only** from a frozen gate (no live state) | `board_memo` | approvalgate → board-memo panel |

\* required. Phase 4 tools (25–27) are the governance layer — note `freeze_approval_gate` is
explicitly immutable, and `generate_board_memo` must read only from the frozen gate.

### 5.3 Evidence capture (v02)
On every tool result (except the evidence/gate/memo types themselves), the client appends an
entry to `state.evidenceLog` (`{ id, metric: result.type, toolCall, scenario, timestamp,
traceable: true }`) — see [public/v02/app.v02.js:240](public/v02/app.v02.js#L240). This log is
what `build_evidence_chain` and `freeze_approval_gate` consume. If you rebuild v02's governance
features, you must keep this running ledger.

---

## 6. UI-binding contract (framework-agnostic — this is the "it changes the UI" part)

This is the heart of what the new team is missing. The pattern is intentionally simple and
maps onto **any** stack (React/Vue/Svelte/vanilla). Reference dispatcher:
`applyToolResult` — v01 [public/app.js:145](public/app.js#L145),
v02 [public/v02/app.v02.js:266](public/v02/app.v02.js#L266).

### 6.1 The contract
Every tool result is a plain object with a **`type` discriminator**. A single dispatcher
switches on `type` and does three things:

1. **Write** the result into a named slice of a central state store.
2. **Switch** the active tab to where that result is shown.
3. **Re-render** (a full re-render is fine; the model speaks only after the UI is updated).

Your new app **MUST** therefore provide, per result `type`: (a) a state field to hold it,
(b) a destination tab/view, and (c) a renderer that reads that field. Implement this as a
reducer / switch / store action — whatever your framework prefers — but keep the `type`→slice→tab
mapping identical so the existing tool handlers and prompts keep working.

### 6.2 Complete `type` → state → tab → surface map

| Result `type` | State slice written | Tab activated | Rendered surfaces |
|---|---|---|---|
| `scenario`, `assumption_update`, `custom_scenario`, `stress_test` | `scenario`, `currentResult`, `latestKpiResult`; sets scenario selector | overview | KPI decision strip (with deltas), scenario title/narrative/recommendation, assumption list, cash-flow chart |
| `comparison` | `comparison` | scenarios | comparison bars, capex mini-table |
| `sensitivity` | `sensitivity` | risk | sensitivity tornado |
| `risk` | `risks` | risk | risk-drivers panel |
| `value_drivers` | `valueDrivers` | risk | value-drivers panel |
| `metric_bridge` | `bridge` | risk | bridge panel |
| `committee_summary` | `committeeSummary` | overview | committee panel |
| `uploaded_model` | `uploadedModel`, `dataConfidence`; recalcs `currentResult`/`latestKpiResult` | overview | data-confidence panel + all KPIs |
| `model_validation` | `dataConfidence` | (no switch) | data-confidence panel |
| `cashflow` | recalcs `currentResult`/`latestKpiResult` | cashflow | cash-flow table |
| `football_field` (v02) | `footballField`, `latestEvResult` | valuation | football-field chart, method cards, **EV + EV/MW KPIs** |
| `wacc_stack` (v02) | `waccStack` | wacc | WACC components + ±50bps grid |
| `ev_sensitivity` (v02) | `evSensitivity` | risk | EV tornado |
| `dc_drivers` (v02) | `dcDrivers` | valuation | DC-drivers panel |
| `build_vs_buy` (v02) | `buildVsBuy` | buildvbuy | build-vs-buy decision matrix |
| `precedent_comps` (v02) | `precedentComps` | comps | comps table + benchmark |
| `ev_scenario_comparison` (v02) | `evScenarioComparison` | valuation | EV-by-scenario panel |
| `quality_of_earnings` (v02) | `qoe` | qoe | QoE waterfall + adjustments |
| `synergy_model` (v02) | `synergyModel` | synergies | synergy bridge; max bid → EV KPI |
| `due_diligence` (v02) | `dueDiligence` | qoe | DD checklist panel |
| `evidence_chain` (v02) | `evidenceChain` | evidence | evidence-chain panel |
| `approval_gate` (v02) | `approvalGates[]` (append), `activeGateVersion` | approvalgate | frozen gate panel |
| `board_memo` (v02) | `boardMemo` | approvalgate | board-memo panel |

After the switch, two universal rules apply to **every** result:
- `if (result.suggestedFollowUps) state.followUps = result.suggestedFollowUps;` → repopulate
  the dynamic quick-prompt buttons.
- `if (result.confidence) state.dataConfidence = result.confidence;`
- Then `render()`, then set status to "Speaking" with `result.narrative.headline`.

### 6.3 KPI delta convention
The decision strip shows a **pinned baseline** (computed once at load) and, for each new
result, a **colored delta vs baseline** rendered next to it. v01 KPIs: IRR, hurdle spread,
NPV, CAPEX, risk score. v02 adds **Enterprise Value** and **EV per MW**. Negative deltas get a
`negative` style (red); positive are the accent/teal. Reference `renderMetrics` /
`renderComputedKpi` ([public/app.js:218-246](public/app.js#L218-L246)). Requirement for the
rebuild: keep a baseline snapshot separate from `latestKpiResult` so deltas remain stable
across the session.

### 6.4 Named surfaces the voice layer touches (checklist)
Decision-strip KPIs (IRR / NPV / CAPEX / Risk, + v02 EV & EV/MW) · scenario selector · scenario
title / narrative / recommendation · assumption list · cash-flow chart · cash-flow table ·
scenario comparison bars + capex mini-table · sensitivity tornado · risk-drivers · value-drivers
· metric bridge · committee/IC panel · data-confidence panel · (v02) football-field chart + method
cards · DC-drivers panel · WACC components + sensitivity grid · EV tornado · build-vs-buy matrix ·
comps table + benchmark · EV-scenario panel · QoE waterfall · synergy bridge · DD checklist ·
evidence chain · approval gate · board memo · dynamic follow-up buttons.

---

## 7. Voice console UX (what to rebuild on screen)

- **Mic button** — toggles `startVoice`/`stopVoice`; shows an `active` state while live.
- **Mute button** — disabled until a session is live; toggles local mic track without ending
  the session.
- **Status label** (`voiceState`) — cycles through human-readable states: *Starting GPT
  Realtime voice → Listening with GPT Realtime → CFO asked / Thinking → Running <Analyst> /
  Updating dashboard → Speaking → Voice idle*, plus error/warning states ("Voice unavailable",
  "Realtime error", "Voice channel warning").
- **Transcript line** — shows the latest CFO transcript and streams the assistant's text
  deltas (trimmed to the last ~220 chars).
- **Typed fallback** — a text input that works **with or without** voice. It routes a typed
  prompt to a tool via keyword inference (`inferToolFromPrompt`,
  [public/app.js:449](public/app.js#L449)): e.g. "hurdle"/"beat the" → `calculate_irr_scenario`;
  "risk driver" → `explain_risk_drivers`; "rank"/"value driver" → `rank_value_drivers`;
  "bridge" → `explain_metric_bridge`; "committee"/"ic summary" → IC summary;
  "stress"/"severe" → `stress_test_case`; "sensitivity" → `run_sensitivity_analysis`;
  "cash flow" → `get_cash_flow_breakdown`; "compare"/"cases" → `compare_scenarios`;
  "validate" → `validate_finance_model`; "upload" → `read_uploaded_model`; otherwise
  `update_assumptions` (with crude number/scenario extraction). **Build this fallback** — it
  keeps the demo working when the mic or network fails, and gives non-voice users the same
  tool-driven UI updates.
- **Static CFO quick-prompts** — preset buttons whose `data-prompt` feeds the same path. v02's
  set ([public/v02/index.html:466](public/v02/index.html#L466)) covers the marquee moments:
  *Football field, WACC build, DC drivers, EV sensitivity, Downside case, IC summary, Build vs
  Buy, Precedent comps, Quality of Earnings, Synergy model, Due diligence, Evidence chain,
  Freeze gate, IC board memo*.
- **Dynamic follow-ups** — after each tool call, `state.followUps` is replaced from the
  result's `suggestedFollowUps`, re-rendering a row of context-aware next-step buttons.
- **Hover-to-expand drawer** — on desktop the console is collapsed and expands on hover; on
  touch devices (`hover: none`) it is always visible.
- **API-key affordance** — an "API Key" button (shows ✓ when a session key is set) lets a user
  paste a browser-side key when the server has none; `checkApiStatus()` polls `/api/health` to
  show "GPT Realtime ready / Voice unavailable / Voice server unavailable".

---

## 8. Config, security & deployment notes for the new team

- **Env vars:** `OPENAI_API_KEY` (required for voice), `OPENAI_REALTIME_MODEL`
  (default `gpt-realtime-2`), `OPENAI_REALTIME_VOICE` (default `marin`), `PORT` (default 3000).
  See `.env.example` and `render.yaml`.
- **Frontend API routing:** [public/config.js](public/config.js) — `API_BASE` is `""` on
  `localhost`/`127.0.0.1` (relative calls) and the deployed origin otherwise (currently
  `https://damac-valuation.onrender.com`). In the new app, point this at the new backend.
- **Microphone requires a secure context:** HTTPS in production, or `http://localhost` in dev.
- **CORS:** the server allows `localhost:3000` and `*.github.io`, and accepts the `X-OpenAI-Key`
  header. Adjust the allowlist to the new app's origin.
- **Graceful degradation:** if voice/token/mic fails, the typed fallback + quick-prompts drive
  exactly the same tools and UI updates. Treat voice as an enhancement, not a hard dependency.
- **Key never reaches the browser** (unless the user explicitly pastes a session key, which is
  held only in `sessionStorage` and sent only to OpenAI via the token request header).

---

## 9. "What the new app must build" — punch list

1. **Backend token endpoint(s)** that inject the API key and POST the exact session config
   (§3.3) — model, voice, transcription, server-VAD, **the full tool-schema array**,
   `tool_choice: "auto"` — to `…/v1/realtime/client_secrets`, and return the ephemeral secret.
   Keep the safety-identifier hash and the 503-when-no-key behavior.
2. **Tool-schema definitions** — all 27 functions (names, descriptions, parameter schemas) from
   Section 5. These are what the model sees; they must match the client handlers.
3. **Client realtime loop** — WebRTC peer connection + `oai-events` data channel implementing
   the exact inbound/outbound event contract in §2.2–2.3 (function-call accumulation by
   `call_id`, `function_call_output`, `response.create` with the narration directive).
4. **Deterministic finance functions** behind every tool — *this is where all numbers come
   from.* Port or re-implement `finance.js` / `finance.v02.js`. **The model must never compute
   figures itself.**
5. **The `applyToolResult`-style dispatcher** — the `type`→state-slice→tab→render mapping in
   Section 6, including the KPI baseline/delta convention and `suggestedFollowUps` handling.
6. **Voice console UI + typed fallback** — mic/mute/status/transcript, keyword-routed typed
   input, static quick-prompts, dynamic follow-ups, secure-context guard, API-key affordance
   (Section 7).
7. **(v02) Governance ledger** — the running `evidenceLog`, the immutable `freeze_approval_gate`
   snapshot, and the gate-only `generate_board_memo` (§5.3).

**The invariant, restated:** voice chooses *which* tool and *what* arguments; deterministic
code computes the numbers and updates the UI; the model narrates afterward. Build to that and
the new app's voice layer will behave like this one.

---

### Source map (read-along)
- [server.js](server.js) — token routes, session config, safety id, health, CORS, static serving.
- [public/finance.js](public/finance.js) — v01 finance engine, `sessionInstructions`, 14 tool schemas.
- [public/v02/finance.v02.js](public/v02/finance.v02.js) — v02 engine, `sessionInstructionsV2`, +13 tool schemas, `realtimeFinanceToolsV2`.
- [public/app.js](public/app.js) — v01 voice loop, event handling, `executeRealtimeTool`, `applyToolResult`, render, typed fallback.
- [public/v02/app.v02.js](public/v02/app.v02.js) — v02 twin (extra slices, evidence ledger, more tabs).
- [public/config.js](public/config.js) — `API_BASE` routing.
- [public/v02/index.html](public/v02/index.html) — tabs, panels, quick-prompt buttons.
