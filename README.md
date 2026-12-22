# cf_ai_edge_sre_copilot

An SRE assistant that runs entirely on Cloudflare. You chat with it, typed or by voice. It runs DNS and HTTP checks from Cloudflare's network, watches endpoints on a schedule, and when something breaks it runs a multi-step investigation as a Cloudflare Workflow and writes an incident report with Llama 3.3.

Live demo: https://cf-ai-edge-sre-copilot.bhosale-sanmesh.workers.dev

Each browser gets its own session. Use "New session" in the header to start over with an empty agent.

I built it for the optional assignment in Cloudflare's Systems Reliability Engineer (Edge) application. I picked an SRE tool over a general chatbot because that's the job: find out quickly whether a problem is DNS, the network, the origin, or nothing at all, and write it down.

## How it covers the assignment

| Requirement | Implementation |
| --- | --- |
| LLM | Llama 3.3 70B (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) on Workers AI. The chat agent uses it with tool calling through the Agents SDK's `createAI` provider and the AI SDK's `streamText`. The investigation Workflow uses the same model to write reports. |
| Workflow / coordination | `SreAgent` is a Durable Object built on the Agents SDK. It coordinates chat, tool calls, and scheduled health checks. `IncidentWorkflow` is a Cloudflare Workflow that runs each investigation as durable, retryable steps and reports progress back to the agent over RPC. |
| User input (chat or voice) | A React chat UI served as Workers static assets over the agent's WebSocket. A mic button uses the browser's Web Speech API, so you can speak a question instead of typing it. |
| Memory / state | Each browser session gets its own agent instance. `AIChatAgent` persists chat history, monitors and incidents live in agent state (synced to the UI as they change), and check history and incident reports go in the Durable Object's SQLite database. |

The assignment suggests Pages for the frontend. I used Workers static assets instead, which Cloudflare now recommends for new full-stack projects. The UI and the agent ship as one Worker with one deploy.

## Things to try

- "Is cloudflare.com healthy right now? Check DNS and HTTP."
- "Compare the A and AAAA records for github.com and tell me if it's behind Cloudflare."
- "Watch https://example.com every 2 minutes."
- "Investigate shop.example.invalid: customers say the site is down." (`.invalid` is a reserved TLD, so this always returns NXDOMAIN and shows the DNS failure path.)
- "What's the uptime and p95 latency for example.com over the last hour?"

The right-hand panel works without the LLM too. You can add a monitor, run a check, start an investigation, and read reports with buttons.

## Architecture

```
Browser (React)                      Cloudflare
+---------------------+   WebSocket  +-----------------------------------------------+
| chat + voice input  | <----------> | Worker: routeAgentRequest -> SreAgent         |
| ops panel           |  state sync  |                                               |
|  monitors/incidents |  + alerts    | SreAgent (Durable Object, one per session)    |
+---------------------+              |  - AIChatAgent: persisted chat history        |
                                     |  - Llama 3.3 on Workers AI, 8 tools           |
                                     |  - state: monitors, incidents                 |
                                     |  - SQLite: checks, incident_reports           |
                                     |  - scheduleEvery(60s) -> runMonitorChecks     |
                                     |  - runWorkflow -> IncidentWorkflow            |
                                     |                                               |
                                     | IncidentWorkflow (Cloudflare Workflows)       |
                                     |  dns -> 3 HTTP probes, 5s apart -> edge trace |
                                     |  -> baseline from SQLite (RPC) -> triage      |
                                     |  -> Llama 3.3 report -> save to agent (RPC)   |
                                     +-----------------------------------------------+
```

### The chat agent

`SreAgent` extends `AIChatAgent`. On each message it builds a system prompt that includes the current monitors and recent incidents, sends the last 16 messages to Llama 3.3, and lets the model call these tools:

| Tool | What it does |
| --- | --- |
| `dns_lookup` | Resolves a record type through 1.1.1.1 (DNS over HTTPS). Returns the rcode, answers with TTLs, and whether DNSSEC validated. |
| `http_check` | GETs a URL from the Worker, following up to 5 redirects. Returns status, latency, key headers and the colo the probe ran from. |
| `edge_trace` | Reads `/cdn-cgi/trace` to tell whether a host is proxied by Cloudflare, and with which colo, HTTP version and TLS version. |
| `watch_endpoint` / `unwatch_endpoint` | Adds or removes a monitor. |
| `check_history` | Uptime, p50/p95 latency, failure count and colos from SQLite. |
| `start_investigation` | Opens an incident and starts `IncidentWorkflow`. |
| `get_incident_report` | Returns the finished report. |

### Monitoring

A single `scheduleEvery(60, "runMonitorChecks")` drives all monitors. Each monitor has its own interval (1 to 60 minutes), and the callback checks only the ones that are due. Every result goes into the `checks` table. After 2 consecutive failures the agent sends a critical alert to the UI and starts an investigation automatically. When the endpoint comes back, the open incident is marked resolved, and the alert says how long it was down.

### Investigations

`IncidentWorkflow` runs these steps. Each one is a `step.do`, so its result is stored, and the workflow resumes from the last finished step if the Worker restarts:

1. Resolve A, AAAA and CNAME through 1.1.1.1.
2. Probe the URL 3 times with `step.sleep("5 seconds")` between probes, to catch flapping. Skipped when DNS returns NXDOMAIN or SERVFAIL.
3. Read the Cloudflare edge trace.
4. Pull a 24-hour baseline from the agent's SQLite over RPC.
5. Run deterministic triage (`src/server/analysis.ts`): DNS failure, unreachable host, Cloudflare 52x origin errors (each code explained), other 5xx, 4xx, flapping, latency regression against the baseline, or healthy.
6. Ask Llama 3.3 to write the report from the evidence and the triage result. If that call fails, a rule-based report is used instead, so an investigation never ends empty.
7. Hand the report back to the agent, which stores it in SQLite, updates the incident, and alerts the UI.

Progress from each step shows up live in the Incidents panel.

## Running it locally

You need Node.js 22 or newer and a Cloudflare account (the free plan includes Workers AI).

```sh
git clone https://github.com/Sanmesh3/cf_ai_edge_sre_copilot.git
cd cf_ai_edge_sre_copilot
npm install
npx wrangler login   # Workers AI always runs on Cloudflare, even during local dev
npm run dev          # http://localhost:5173
```

Durable Objects, SQLite, the scheduler and Workflows all run locally under `npm run dev`. Only the model calls go to Cloudflare.

If you want to try it without a Cloudflare login, run `OFFLINE=1 npm run dev`. Chat replies will fail with a clear error, but monitors, investigations and reports work (reports fall back to the rule-based version).

Other scripts:

```sh
npm test            # 38 unit tests: validation, probes (stubbed fetch), triage, stats
npm run typecheck
npm run deploy      # vite build && wrangler deploy
```

## Design notes

- Triage runs before the LLM. Rules decide the severity and category, and the model explains them. That keeps the report tied to measured values and gives a useful fallback.
- Llama 3.3 on Workers AI has a 24k-token context window. Tool results are trimmed to the fields that matter, only the last 16 messages go to the model, and older tool calls are pruned.
- Guardrails on outbound requests: targets must be public hostnames over http or https on ports 80, 443, 8080 or 8443. IP literals, `localhost`, `.local`, `.internal` and similar names are refused, and so are URLs with credentials. Every redirect is re-checked against the same rules. Response bodies are never read, except for the small `/cdn-cgi/trace` text.
- Limits per session: 5 monitors, 1 to 60 minute intervals, monitors expire after 24 hours, at most 2 investigations at once, 20 incidents kept, and 7 days of check history.
- Sessions are a random ID stored in `localStorage` that names the Durable Object. There's no login, so anyone who has the ID could connect to that session. That's fine for a demo. A real deployment would put Cloudflare Access or proper auth in front.
- All measurements come from the colo the Worker runs in, not from a global probe network. The colo is reported with every check so you know where a measurement came from.
- A Worker's `fetch()` response carries Cloudflare's own `server: cloudflare`, `cf-ray` and `cf-cache-status` headers even when the target isn't on Cloudflare. I found this when the live app called github.com and google.com "served by Cloudflare". So the HTTP check only reports where the probe ran, and `edge_trace` alone decides whether a host is proxied. Reports include cache status only for proxied hosts.

## Project layout

```
src/
  server/
    index.ts        Worker entry: /healthz and routeAgentRequest
    agent.ts        SreAgent: chat, state, SQLite, scheduler, workflow callbacks
    workflow.ts     IncidentWorkflow
    tools.ts        tool definitions for the LLM
    diagnostics.ts  DNS over HTTPS, HTTP check, edge trace
    analysis.ts     triage rules and fallback report
    prompts.ts      every runtime prompt sent to the LLM
    stats.ts        uptime and percentile summaries
    validate.ts     target validation
  client/           React UI (chat, voice, ops panel, report viewer)
  shared/types.ts   types shared by the Worker and the UI
test/               Vitest unit tests
wrangler.jsonc      bindings: AI, Durable Object, Workflow, assets
```

## AI-assisted development

I built this with Claude Code. My prompts are in [PROMPTS.md](PROMPTS.md), and the prompts the app itself sends to Llama 3.3 are in [`src/server/prompts.ts`](src/server/prompts.ts).
