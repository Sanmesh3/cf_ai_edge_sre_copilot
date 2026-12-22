<div align="center">

<img src="public/favicon.svg" width="72" height="72" alt="Edge SRE Copilot logo" />

# Edge SRE Copilot

An AI site reliability engineer that runs entirely on Cloudflare.<br />
Ask about any host by typing or speaking. It checks DNS and HTTP from Cloudflare's network, watches your endpoints,<br />
and investigates outages with a durable Workflow that writes the incident report.

<a href="https://cf-ai-edge-sre-copilot.bhosale-sanmesh.workers.dev"><img src="https://img.shields.io/badge/Live_demo-Open_the_app-F38020?style=for-the-badge&logo=cloudflare&logoColor=white" alt="Live demo: open the app" /></a>

<img src="https://img.shields.io/badge/Workers_AI-Llama_3.3_70B-F38020?logo=cloudflare&logoColor=white" alt="Workers AI: Llama 3.3 70B" />
<img src="https://img.shields.io/badge/Agents_SDK-Durable_Objects-F38020?logo=cloudflare&logoColor=white" alt="Agents SDK on Durable Objects" />
<img src="https://img.shields.io/badge/Cloudflare-Workflows-F38020?logo=cloudflare&logoColor=white" alt="Cloudflare Workflows" />
<img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
<img src="https://img.shields.io/badge/React_19-20232A?logo=react&logoColor=61DAFB" alt="React 19" />
<img src="https://img.shields.io/badge/tests-38_passing-2EA44F?logo=vitest&logoColor=white" alt="38 tests passing" />

[What it does](#what-it-does) · [How it works](#how-it-works) · [Run it locally](#run-it-locally) · [Design notes](#design-notes) · [Prompt history](PROMPTS.md)

<br />

<img src="docs/screenshot.png" alt="The app answering whether cloudflare.com is healthy, next to a panel with a watched endpoint and a SEV1 incident" width="100%" />

</div>

<br />

I built this for the optional assignment in Cloudflare's Systems Reliability Engineer (Edge) application. I picked an SRE tool over a general chatbot because that's the job: find out quickly whether a problem is DNS, the network, the origin, or nothing at all, and write it down.

## What it does

<table>
<tr>
<td valign="top">

**Checks any public host when you ask.** DNS goes through 1.1.1.1, the HTTP check runs from the Cloudflare data center the Worker is in, and the edge trace shows whether the host sits behind Cloudflare.

**Watches up to 5 endpoints on a schedule.** After 2 failed checks in a row it sends an alert and opens an investigation on its own. When the endpoint recovers, it closes the incident and tells you how long it was down.

**Investigates outages as a Cloudflare Workflow.** DNS, three spaced HTTP probes, the edge trace and a 24-hour baseline feed a rule-based triage, and Llama 3.3 writes the report from that evidence.

**Keeps each session's memory.** Chat history, monitors, incidents and reports live in a Durable Object with SQLite, so a page reload loses nothing.

**Takes voice input and works on a phone.** The mic button uses the browser's Web Speech API.

</td>
<td width="250" valign="top">
<img src="docs/mobile.png" width="250" alt="The same session on a phone-sized screen" />
</td>
</tr>
</table>

## How it covers the assignment

| Requirement | Implementation |
| --- | --- |
| LLM | Llama 3.3 70B (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) on Workers AI. The chat agent uses it with tool calling through the Agents SDK's `createAI` provider and the AI SDK's `streamText`. The investigation Workflow uses the same model to write reports. |
| Workflow / coordination | `SreAgent` is a Durable Object built on the Agents SDK. It coordinates chat, tool calls and scheduled health checks. `IncidentWorkflow` is a Cloudflare Workflow that runs each investigation as durable, retryable steps and reports progress back to the agent over RPC. |
| User input (chat or voice) | A React chat UI served as Workers static assets over the agent's WebSocket. The mic button turns speech into a question with the Web Speech API. |
| Memory / state | Each browser session gets its own agent instance. `AIChatAgent` persists chat history, monitors and incidents live in agent state (synced to the UI as they change), and check history and incident reports go in the Durable Object's SQLite database. |

The assignment suggests Pages for the frontend. I used Workers static assets instead, which Cloudflare now recommends for new full-stack projects. The UI and the agent ship as one Worker with one deploy.

## Things to try

Open the [live demo](https://cf-ai-edge-sre-copilot.bhosale-sanmesh.workers.dev) and ask:

| Ask this | What you'll see |
| --- | --- |
| Is cloudflare.com healthy right now? Check DNS and HTTP. | DNS and HTTP checks run in parallel, then a one-line verdict with the evidence |
| Compare the A and AAAA records for github.com and tell me if it's behind Cloudflare. | Two DNS lookups plus an edge trace (github.com is not on Cloudflare) |
| Watch https://example.com every 2 minutes. | A new monitor in the side panel, with a latency sparkline that fills in over time |
| Investigate shop.example.invalid: customers say the site is down. | A Workflow that finds NXDOMAIN and writes a SEV1 report (`.invalid` is a reserved TLD, so it never resolves) |
| What's the uptime and p95 latency for example.com over the last hour? | Stats from the check history in SQLite |

The side panel works without the LLM too: you can add a monitor, run a check, start an investigation and read reports with buttons. Each browser gets its own session, and "New session" in the header starts over with an empty agent.

## How it works

```mermaid
flowchart LR
    user(["You: chat or voice"])
    subgraph cf["Cloudflare"]
        direction TB
        worker["Worker<br/>static assets + agent routing"]
        agent["SreAgent<br/>Durable Object, one per session"]
        db[("SQLite<br/>checks, incident reports")]
        wf["IncidentWorkflow<br/>Cloudflare Workflows"]
        llm["Workers AI<br/>Llama 3.3 70B"]
    end
    net["Public internet<br/>1.1.1.1 DNS over HTTPS, target hosts"]

    user <-->|"WebSocket: chat, state sync, alerts"| worker
    worker --> agent
    agent <--> db
    agent <-->|"tool calling"| llm
    agent -->|"runWorkflow"| wf
    wf -->|"progress, report (RPC)"| agent
    wf -->|"write report"| llm
    agent -->|"health checks every 60 s"| net
    wf -->|"DNS, probes, edge trace"| net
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

Each step of `IncidentWorkflow` is a `step.do`, so its result is stored and the workflow resumes from the last finished step if the Worker restarts. Progress from each step shows up live in the Incidents panel.

```mermaid
sequenceDiagram
    autonumber
    actor You
    participant A as SreAgent
    participant W as IncidentWorkflow
    participant N as DNS and target host
    participant L as Llama 3.3
    You->>A: Investigate shop.example.com, customers say it's down
    A->>W: runWorkflow(url, symptom)
    W->>N: Resolve A, AAAA and CNAME via 1.1.1.1
    W->>N: 3 HTTP probes, 5 s apart (skipped on NXDOMAIN or SERVFAIL)
    W->>N: Read /cdn-cgi/trace
    W->>A: Fetch the 24 h baseline from SQLite (RPC)
    Note over W: Rule-based triage sets severity and category
    W->>L: Evidence and triage result
    L-->>W: Markdown incident report
    W->>A: completeInvestigation (RPC)
    A-->>You: Alert, plus the report in the Incidents panel
```

Triage (`src/server/analysis.ts`) sorts each case into DNS failure, unreachable host, Cloudflare 52x origin error (each code explained), other 5xx, 4xx, flapping, latency regression against the baseline, or healthy. If the LLM call fails, a rule-based report is saved instead, so an investigation never ends empty.

<p align="center">
<img src="docs/report.png" width="90%" alt="An incident report written by Llama 3.3 for a domain that returns NXDOMAIN" />
<br />
<sub>A report from the live app for a domain that doesn't resolve</sub>
</p>

## Run it locally

You need Node.js 22 or newer and a Cloudflare account (the free plan includes Workers AI).

```sh
git clone https://github.com/Sanmesh3/cf_ai_edge_sre_copilot.git
cd cf_ai_edge_sre_copilot
npm install
npx wrangler login   # Workers AI always runs on Cloudflare, even during local dev
npm run dev          # http://localhost:5173
```

Durable Objects, SQLite, the scheduler and Workflows all run locally under `npm run dev`. Only the model calls go to Cloudflare.

To try it without a Cloudflare login, run `OFFLINE=1 npm run dev`. Chat replies will fail with a clear error, but monitors, investigations and reports work (reports fall back to the rule-based version).

| Command | What it does |
| --- | --- |
| `npm test` | 38 unit tests: target validation, probes with a stubbed `fetch`, triage and stats |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run deploy` | `vite build && wrangler deploy` to your own account |

## Design notes

- Triage runs before the LLM. Rules decide the severity and category, and the model explains them. That keeps the report tied to measured values and gives a useful fallback.
- Llama 3.3 on Workers AI has a 24k-token context window. Tool results are trimmed to the fields that matter, only the last 16 messages go to the model, and older tool calls are pruned.
- Outbound requests are restricted: targets must be public hostnames over http or https on ports 80, 443, 8080 or 8443. IP literals, `localhost`, `.local`, `.internal` and similar names are refused, and so are URLs with credentials. Every redirect is re-checked against the same rules. Response bodies are never read, except for the small `/cdn-cgi/trace` text.
- Limits per session: 5 monitors, 1 to 60 minute intervals, monitors expire after 24 hours, at most 2 investigations at once, 20 incidents kept, and 7 days of check history.
- Sessions are a random ID stored in `localStorage` that names the Durable Object. There's no login, so anyone who has the ID could connect to that session. That's fine for a demo. A real deployment would put Cloudflare Access or proper auth in front.
- All measurements come from the colo the Worker runs in, not from a global probe network. The colo is reported with every check so you know where a measurement came from.
- A Worker's `fetch()` response carries Cloudflare's own `server: cloudflare`, `cf-ray` and `cf-cache-status` headers even when the target isn't on Cloudflare. I found this when the live app called github.com and google.com "served by Cloudflare". So the HTTP check only reports where the probe ran, and `edge_trace` alone decides whether a host is proxied. Reports include cache status only for proxied hosts.

<details>
<summary><b>Project layout</b></summary>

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
docs/               screenshots used in this README
wrangler.jsonc      bindings: AI, Durable Object, Workflow, assets
```

</details>

## AI-assisted development

I built this with Claude Code. My prompts are in [PROMPTS.md](PROMPTS.md), and the prompts the app itself sends to Llama 3.3 are in [`src/server/prompts.ts`](src/server/prompts.ts).
