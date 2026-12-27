<div align="center">

<img src="public/favicon.svg" width="72" height="72" alt="Edge SRE Copilot logo" />

# Edge SRE Copilot

<b>An AI site reliability engineer that runs entirely on Cloudflare.</b><br />
Ask about any host by typing or speaking. It checks DNS and HTTP from Cloudflare's network, watches your endpoints, and investigates outages with a durable Workflow that writes the incident report.

<a href="https://cf-ai-edge-sre-copilot.bhosale-sanmesh.workers.dev"><img src="https://img.shields.io/badge/Live_demo-Open_the_app-F38020?style=for-the-badge&logo=cloudflare&logoColor=white" alt="Live demo: open the app" /></a>

<img src="https://img.shields.io/badge/Workers_AI-Llama_3.3_70B-F38020?logo=cloudflare&logoColor=white" alt="Workers AI: Llama 3.3 70B" />
<img src="https://img.shields.io/badge/Agents_SDK-Durable_Objects-F38020?logo=cloudflare&logoColor=white" alt="Agents SDK on Durable Objects" />
<img src="https://img.shields.io/badge/Cloudflare-Workflows-F38020?logo=cloudflare&logoColor=white" alt="Cloudflare Workflows" />
<img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
<img src="https://img.shields.io/badge/React_19-20232A?logo=react&logoColor=61DAFB" alt="React 19" />
<img src="https://img.shields.io/badge/tests-144_passing-2EA44F?logo=vitest&logoColor=white" alt="144 tests passing" />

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

**Takes voice input and works on a phone.** The mic records a short clip in the browser and Whisper on Workers AI turns it into text, so voice works the same in Chrome, Safari and Firefox, on a laptop or a phone.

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
| User input (chat or voice) | A React chat UI served as Workers static assets over the agent's WebSocket. The mic button records a clip with `MediaRecorder`, stops when you pause, and posts it to `/api/transcribe`, where Whisper (`@cf/openai/whisper-large-v3-turbo`) on Workers AI turns it into the question. |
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
flowchart TB
    user(["You: chat or voice"])
    subgraph cf["Cloudflare"]
        worker["Worker<br/>static assets + routing"]
        agent["SreAgent<br/>Durable Object per session"]
        db[("SQLite<br/>checks, reports")]
        llm["Workers AI<br/>Llama 3.3 70B, Whisper"]
        wf["IncidentWorkflow<br/>Cloudflare Workflows"]
    end
    net["Public internet<br/>1.1.1.1 DoH, target hosts"]

    user <-->|"WebSocket, voice clips"| worker
    worker --> agent
    worker -->|"transcribe"| llm
    agent <--> db
    agent <-->|"tool calls"| llm
    agent -->|"start"| wf
    wf -->|"progress, report"| agent
    wf -->|"report"| llm
    agent -->|"checks"| net
    wf -->|"probes"| net
```

### The chat agent

`SreAgent` extends `AIChatAgent`. On each message it builds a system prompt that includes the current monitors and recent incidents, sends the last 16 messages to Llama 3.3, and lets the model call these tools:

| Tool | What it does |
| --- | --- |
| `dns_lookup` | Resolves a record type through 1.1.1.1 (DNS over HTTPS). Returns the rcode, answers with TTLs, and whether DNSSEC validated. |
| `http_check` | GETs a URL from the Worker, following up to 5 redirects. Returns a plain verdict line, status, latency, key headers and the colo the probe ran from. |
| `edge_trace` | Reads `/cdn-cgi/trace` to tell whether a host is proxied by Cloudflare, and with which colo, HTTP version and TLS version. |
| `watch_endpoint` / `unwatch_endpoint` | Adds or removes a monitor. |
| `check_history` | Uptime, p50/p95 latency, failure count and colos from SQLite. |
| `start_investigation` | Opens an incident and starts `IncidentWorkflow`. |
| `get_incident_report` | Returns the finished report. |

### Monitoring

A single `scheduleEvery(60, "runMonitorChecks")` drives all monitors. Each monitor has its own interval (1 to 60 minutes), and the callback checks only the ones that are due. Every result goes into the `checks` table. After 2 consecutive failures the agent sends a critical alert to the UI and starts an investigation automatically. When the endpoint comes back, the open incident is marked resolved, and the alert says how long it was down.

The monitor remembers when the failures began, so the reported downtime starts at the first failed check. An incident opened during the outage counts as covering it; an older one that nobody closed doesn't. If two investigations are already running, the new one waits and starts when a slot is free.

"Down" means no response or a 5xx. A 4xx shows as `degraded` with one warning, because the server is up and rejected the request, and it doesn't count against uptime.

A host that answers with HTTP 429 or a bot challenge gets the status `limited`, not `down`. It doesn't count toward the 2 failures, and the monitor backs off: the next check waits twice the interval, doubling for each limited check in a row, never sooner than the server's `Retry-After` and never longer than an hour.

### Investigations

Each step of `IncidentWorkflow` is a `step.do`, so its result is stored and the workflow resumes from the last finished step if the Worker restarts. Progress from each step shows up live in the Incidents panel. HTTP probes are skipped when DNS returns NXDOMAIN or SERVFAIL.

```mermaid
sequenceDiagram
    autonumber
    actor You
    participant A as SreAgent
    participant W as IncidentWorkflow
    participant N as Internet
    participant L as Llama 3.3
    You->>A: "shop.example.com is down"
    A->>W: runWorkflow
    W->>N: DNS via 1.1.1.1
    W->>N: 3 HTTP probes, 5 s apart
    W->>N: /cdn-cgi/trace
    W->>A: 24 h baseline (RPC)
    Note over W: Rule-based triage
    W->>L: Evidence + triage
    L-->>W: Report
    W->>A: Save report (RPC)
    A-->>You: Alert + report
```

Triage (`src/server/analysis.ts`) sorts each case into DNS failure, unreachable host, Cloudflare 52x origin error (each code explained), other 5xx, 4xx, rate-limited, flapping, latency regression against the baseline, inconclusive (no probes ran), or healthy. If the LLM call fails, a rule-based report is saved instead, so an investigation never ends empty.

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
| `npm test` | 144 unit tests: target validation, the agent's monitor and incident wiring, the investigation Workflow, probes with a stubbed `fetch`, monitor state and backoff, the latency chart, the rate limiter, the transcribe endpoint, tool output, voice stop rules, triage and stats |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run deploy` | `vite build && wrangler deploy` to your own account |

The tests run in Node and need no Cloudflare account. Logic is kept out of the Durable Objects and the Worker entry so it can be tested directly: monitor state changes and backoff in `monitoring.ts`, the transcribe endpoint in `transcribe.ts`, and the voice stop rules in `client/components/voice.ts`. The `RateLimiter` tests run the real class over in-memory storage, with `cloudflare:workers` aliased to a small stub in `vitest.config.ts`. The `SreAgent` tests run the real class over a small stand-in for the Agents SDK base class. The `IncidentWorkflow` tests do the same with steps that run immediately. Durable step storage, scheduling and the model's answers only exist on Cloudflare, so those were checked against the deployed app. GitHub Actions runs the typecheck, tests and build on every push.

### Rate limiting

Rate limits come up in both directions.

**When a site rate-limits the app.** Large sites often answer requests from cloud IP ranges with HTTP 429, and Cloudflare Workers share those ranges. An early version treated anything outside 2xx and 3xx as "down", so the live app told me google.com was down when Google had answered in milliseconds. A 429, or a 403/503 with `cf-mitigated: challenge`, now means the server is reachable and refused an automated request:

- The HTTP check marks the result `throttled` and reads `Retry-After`.
- The chat tool leads with a verdict such as "UP. The server answered but refused this automated probe (HTTP 429 Too Many Requests). That is rate limiting, not an outage." The system prompt also tells the model never to call a 429 down.
- Monitors show `limited` and back off, as described above.
- Triage reports `rate-limited` (SEV3) when every probe was refused, and ignores refused probes when judging the rest. Investigations stop probing after the first 429, since more probes only add load.
- Uptime and latency stats leave rate-limited checks out, because they measured nothing.

The probe still identifies itself honestly in its User-Agent. Pretending to be a browser to get past a site's bot rules would be the wrong fix.

**When the app limits its visitors.** Each limit is counted by a small Durable Object, `RateLimiter`, with one instance per rule and key. It keeps a sliding-window log of recent hits, so the count is exact and global, and an alarm clears its storage once the window is empty.

| Rule | Key | Limit | Protects |
| --- | --- | --- | --- |
| `host` | target hostname | 30 requests a minute, across all sessions, counting redirect hops and edge traces | Other people's sites. The demo can't be used to hammer one. |
| `ai` | client IP | 15 a minute | Workers AI quota. Counts chat messages and voice transcriptions. |
| `investigation` | client IP | 5 a minute | Workflow runs. |

The client IP comes from `CF-Connecting-IP`. The agent stores it on each WebSocket connection in `onConnect` and reads it back with `getCurrentAgent()`, so the limit follows the visitor across sessions. Scheduled monitor checks and Workflow steps have no visitor, so only the per-host limit applies to them. A chat check reuses a result for the same URL from the last 15 seconds, since the model sometimes asks twice. A visitor over the chat limit gets a plain reply that says when to try again, streamed without calling the model at all. If the limiter itself fails, the request goes through, so a limiter problem can't take the app down.

I first used the [Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) binding. Its counts are approximate and kept separately in each Cloudflare location. In production it let more than 100 requests in a few minutes through a limit of 15 a minute, all from one IP. A limit like "30 probes per host across all sessions" is meant to be global anyway, which is the case Cloudflare's docs point to Durable Objects for. The cost is one Durable Object call per limited request.

## Design notes

- Triage runs before the LLM. Rules decide the severity and category, and the model explains them. That keeps the report tied to measured values and gives a useful fallback.
- Llama 3.3 on Workers AI has a 24k-token context window. Tool results are trimmed to the fields that matter, only the last 16 messages go to the model, and older tool calls are pruned.
- Outbound requests are restricted: targets must be public hostnames over http or https on ports 80, 443, 8080 or 8443. IP literals, `localhost`, `.local`, `.internal` and similar names are refused, and so are URLs with credentials. Every redirect is re-checked against the same rules. Response bodies are never read, except for the small `/cdn-cgi/trace` text.
- Text from a checked site (TXT records, headers, redirect URLs) reaches the model, so a site could try to plant instructions there. Tool results strip control characters and cut long values, both prompts say to treat that text as data, and the UI never loads images from a reply. This lowers the risk but can't remove it. The tools can only check public hosts and manage this session's monitors.
- When the edge trace is refused or fails, the answer is "unknown", not "not proxied by Cloudflare".
- Clients can't write agent state. The Agents SDK allows it by default, which would skip the URL checks and the limits below, so `SreAgent` rejects it in `validateStateChange`. All changes go through its callable methods.
- Limits per session: 5 monitors, 1 to 60 minute intervals, monitors expire after 24 hours (adding one again renews it), at most 2 investigations at once, 20 incidents kept, and 7 days of check history. The rate limits above apply on top of these.
- Voice moved from the Web Speech API to Whisper. Web Speech sends audio to the browser vendor's speech service: it worked on my phone but failed on a desktop Chrome, and Firefox doesn't have it. Recording with `MediaRecorder` and transcribing on Workers AI works in every current browser, keeps the audio on Cloudflare, and shows a clear message when the microphone is blocked. Clips are capped at 30 seconds in the browser and 2 MB on the server, and `/api/transcribe` accepts posts only from the app's own page.
- Sessions are a random ID stored in `localStorage` that names the Durable Object. There's no login, so anyone who has the ID could connect to that session. That's fine for a demo. A real deployment would put Cloudflare Access or proper auth in front.
- All measurements come from the colo the Worker runs in, not from a global probe network. The colo is reported with every check so you know where a measurement came from.
- A Worker's `fetch()` response carries Cloudflare's own `server: cloudflare`, `cf-ray` and `cf-cache-status` headers even when the target isn't on Cloudflare. I found this when the live app called github.com and google.com "served by Cloudflare". So the HTTP check only reports where the probe ran, and `edge_trace` alone decides whether a host is proxied. Reports include cache status only for proxied hosts.

<details>
<summary><b>Project layout</b></summary>

```
src/
  server/
    index.ts        Worker entry: /healthz, /api/transcribe, routeAgentRequest
    transcribe.ts   /api/transcribe: voice clips to Whisper, with origin, size and rate checks
    agent.ts        SreAgent: chat, state, SQLite, scheduler, workflow callbacks
    workflow.ts     IncidentWorkflow
    tools.ts        tool definitions for the LLM
    diagnostics.ts  DNS over HTTPS, HTTP check, edge trace
    analysis.ts     triage rules and fallback report
    monitoring.ts   monitor status and state changes, backoff, HTTP verdict, sliding window
    ratelimit.ts    RateLimiter Durable Object and the limit rules
    prompts.ts      every runtime prompt sent to the LLM
    stats.ts        uptime and percentile summaries
    validate.ts     target validation
  client/           React UI (chat, voice, ops panel, report viewer)
  shared/types.ts   types shared by the Worker and the UI
test/               Vitest unit tests (Node, no Cloudflare account needed)
docs/               screenshots used in this README
wrangler.jsonc      bindings: AI, Durable Objects, Workflow, assets
```

</details>

## AI-assisted development

I built this with Claude Code. The interface follows the [unslop](https://github.com/heydamir/unslop) design skill by Damir Sokolovsky ([@heydamir](https://x.com/heydamir)), CC BY 4.0. My prompts are in [PROMPTS.md](PROMPTS.md), and the prompts the app itself sends to Llama 3.3 are in [`src/server/prompts.ts`](src/server/prompts.ts).

## License

[MIT](LICENSE)
