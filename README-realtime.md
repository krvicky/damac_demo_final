# Realtime Voice Module — Backend & Config

The voice co-pilot mints a short-lived OpenAI Realtime session token server-side so
the raw API key never reaches the browser. The browser then talks **directly** to
OpenAI over WebRTC; the backend is involved only to mint that ephemeral token.

- `config.js` — frontend runtime config (`window.VALUATION_CONFIG`): API base, token
  endpoint, default model (`gpt-realtime-2`) and voice (`marin`).
- `server/server.js` — zero-dependency Node server (native `http` + global `fetch`).
  Mints the token, serves `/api/health`, and static-serves the app root for local dev.

---

## 1. Local development

```bash
# from the project root
export OPENAI_API_KEY=sk-...        # Windows PowerShell: $env:OPENAI_API_KEY = "sk-..."
node server/server.js
```

Then open <http://localhost:3000/index.html> and click the mic.

- On `localhost`/`127.0.0.1` the server static-serves the project root, so the app and
  the token endpoint are same-origin (`config.js` sets `API_BASE = ""`).
- The microphone needs a secure context — `http://localhost` qualifies, as does HTTPS.
- No API key? The dashboard still works; only voice is disabled. You can also paste a
  browser-side key via the app's "API Key" button — it is sent as the `X-OpenAI-Key`
  header and held only in the browser's `sessionStorage`.

Health check:

```bash
curl http://localhost:3000/api/health
# {"ok":true,"realtimeConfigured":true,"realtimeModel":"gpt-realtime-2","realtimeVoice":"marin"}
```

Run the smoke tests (no real OpenAI calls):

```bash
node server/server.test.js
```

---

## 2. Production (Render + GitHub Pages frontend)

1. Deploy `server/` to Render as a Node **web service** (`render.yaml` is provided:
   `type: web`, `env: node`, `startCommand: node server/server.js`).
2. In the **Render dashboard → Environment**, set `OPENAI_API_KEY`. It is marked
   `sync: false`, so it is never committed to the repo. Optionally override
   `OPENAI_REALTIME_MODEL` / `OPENAI_REALTIME_VOICE`.
3. The GitHub Pages frontend's `config.js` detects it is **not** on localhost and points
   `API_BASE` at the Render origin (`https://damac-valuation.onrender.com`), so token
   requests hit the deployed backend. CORS allows `localhost`, `127.0.0.1`, and any
   `*.github.io` origin.

If you deploy under a different Render URL, update `API_BASE` in `config.js` (and set
`PROD_ORIGIN` in the Render env so CORS reflects the right fallback origin).

---

## 3. How the master app injects / overrides the token endpoint

`config.js` exposes `tokenEndpoint` as a getter derived from `API_BASE`. A host shell can
override it by assigning the property **before** the voice module boots — the assignment
shadows the getter, so the override wins:

```js
// master-app shell, before RealtimeCopilot connects:
window.VALUATION_CONFIG.tokenEndpoint = 'https://my-gateway.example.com/api/v02/realtime-token';
```

`RealtimeCopilot` reads `tokenEndpoint`/`model`/`voice` from `VALUATION_CONFIG`, so this is
the single seam for re-pointing the backend without touching module code.

---

## 4. Security note

- The OpenAI API key lives **only** in the server environment (Render dashboard / local
  env). It is never in the repo (`OPENAI_API_KEY` is `sync: false` in `render.yaml`) and
  never sent to the browser.
- Only the **ephemeral** client secret minted by `/api/v02/realtime-token` reaches the
  client, and it is short-lived.
- The optional browser-side key (`X-OpenAI-Key`) is a user-supplied fallback held only in
  `sessionStorage` and forwarded straight to OpenAI via the token request — it is never
  persisted server-side.
- Each token request carries an `OpenAI-Safety-Identifier` = `sha256(caller-ip)`, a stable
  but privacy-preserving caller id.

---

## 4. Packaging into the DamacDemo master app (replacing valuationIQ)

The master app (github.com/shivateen/DamacDemo) builds `src/` → `public/` via
`python3 scripts/build_platform.py` and deploys `public/` to GitHub Pages. ValuationIQ is
copied wholesale: `build_valuationiq()` does `copytree(src/apps/valuationiq → public/valuationiq)`
and injects a `postMessage({__showBar})` hook into its `index.html`; the shell iframes
`valuationiq/index.html`.

To drop this module in:

1. Replace the contents of `src/apps/valuationiq/` with this folder's **frontend** files:
   `index.html` (entry — keep this name), `support.js`, `config.js`, `ui-registry.js`,
   `valuation-model.js`, `realtime-copilot.js`. (The `*.test.js`, `voice/`, and `server/`
   files are dev-only — do **not** ship them into the Pages build.)
2. Point production at the Render token endpoint: in `config.js`, `API_BASE` already resolves to
   `https://damac-valuation.onrender.com` off-localhost. Change it if you stand up a new Render
   service. The frontend calls `${API_BASE}/api/v02/realtime-token`.
3. Deploy `server/` to Render (separate from Pages): create a Render Web Service from this repo/dir,
   start command `node server/server.js`, and set `OPENAI_API_KEY` in the Render dashboard. CORS in
   `server.js` already allows `*.github.io` + localhost.
4. Build & verify locally: `python3 scripts/build_platform.py` then confirm `public/valuationiq/`
   exists and the CI check `test -d public/valuationiq` passes. Load `public/index.html` → shell →
   ValuationIQ; the `__showBar` hook fires and voice connects via the Render endpoint over HTTPS.

GitHub Pages serves the static frontend only; the OpenAI key lives solely in Render env — never in
the repo or the browser. Mic works because Pages is HTTPS.
