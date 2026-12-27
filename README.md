<div align="center">

<img src="public/favicon.svg" width="72" height="72" alt="Edge SRE Copilot logo" />

# Edge SRE Copilot

<b>An AI assistant for first-pass outage triage, running entirely on Cloudflare.</b><br />
Ask about any host by typing or speaking. It checks DNS and HTTP from Cloudflare's network, watches your endpoints, and investigates outages with a durable Workflow that writes the incident report.

<a href="https://cf-ai-edge-sre-copilot.bhosale-sanmesh.workers.dev"><img src="https://img.shields.io/badge/Live_demo-Open_the_app-F38020?style=for-the-badge&logo=cloudflare&logoColor=white" alt="Live demo: open the app" /></a>

<img src="https://img.shields.io/badge/Workers_AI-Llama_3.3_70B-F38020?logo=cloudflare&logoColor=white" alt="Workers AI: Llama 3.3 70B" />
<img src="https://img.shields.io/badge/Agents_SDK-Durable_Objects-F38020?logo=cloudflare&logoColor=white" alt="Agents SDK on Durable Objects" />
<img src="https://img.shields.io/badge/Cloudflare-Workflows-F38020?logo=cloudflare&logoColor=white" alt="Cloudflare Workflows" />
<img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
<img src="https://img.shields.io/badge/React_19-20232A?logo=react&logoColor=61DAFB" alt="React 19" />
<img src="https://img.shields.io/badge/tests-220_passing-2EA44F?logo=vitest&logoColor=white" alt="220 tests passing" />

[What it does](#what-it-does) · [How it works](#how-it-works) · [Rate limiting](#rate-limiting) · [Run it locally](#run-it-locally) · [Design notes](#design-notes)

<br />

<img src="docs/screenshot.png" alt="The app answering whether cloudflare.com is healthy, next to a panel with a watched endpoint and a SEV1 incident" width="100%" />

</div>

<br />

I built this for the optional assignment in Cloudflare's Systems Reliability Engineer (Edge) application. I picked an SRE tool over a general chatbot because that's the job: find out quickly whether a problem is DNS, the network, the origin, or nothing at all, and write it down. It sees what an outside client sees: DNS, HTTP and TLS. It has no access to logs, metrics or deploy history.

## What it does

<table>
<tr>
<td valign="top">

**Checks any public host when you ask.** DNS goes through 1.1.1.1, the HTTP check runs from one Cloudflare data center (a "colo"), and the edge trace, a small text page every Cloudflare site serves, shows whether the host sits behind Cloudflare.

**Watches up to 5 endpoints for 24 hours.** After 2 failed checks in a row it opens an investigation on its own. When the endpoint recovers, it closes the incident and records how long it was down. Checks go on with the tab closed, but alerts only show in an open one: there is no email or paging.

**Investigates outages as a Cloudflare Workflow.** DNS, three spaced HTTP probes, the edge trace and this session's own checks from the last 24 hours, if any, feed a rule-based triage, and Llama 3.3 writes the report from that evidence.

**Keeps each session's memory.** Chat history, monitors, incidents and reports live in a Durable Object with SQLite, so they survive a page reload. A session is deleted a week after its last visit.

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
| What's the uptime and p95 latency for example.com over the last hour? | Stats from the check history in SQLite. Ask to watch it first, or there is nothing to report. |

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

`SreAgent` extends `AIChatAgent`. On each message it builds a system prompt that includes the current monitors and recent incidents, sends the last 16 messages (fewer if they are long) to Llama 3.3, and lets the model call these tools:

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

Monitors expire after 24 hours, and adding one again renews it. Alerts are messages to the open page and aren't stored. The incident and its report are.

| Status | Meaning |
| --- | --- |
| Down | No response, or a 5xx. The only status that counts as a failure. |
| Rejecting requests | A 4xx, or redirects the check can't follow. The server is up and refused this request, so it warns once and uptime isn't affected. |
| Slow | A good answer that took 2 seconds or more. |
| Up, rate limited | HTTP 429 or a bot challenge. The next check waits twice the interval, doubling each time, and at least as long as `Retry-After`, up to an hour at most. |
| Not checked recently | This app's own limits held the checks back, so the last status may be out of date. |

Some rules keep one problem from being counted wrongly:

- Two failures less than 30 seconds apart are one blip, and a check that is already running is shared, so clicking "Check now" twice can't open an incident.
- A 429 breaks a run of failures, because the server answered. During an outage it ends the downtime, and the incident closes at the next normal answer.
- An endpoint that keeps failing and recovering is investigated at most once every 30 minutes. If it stays down past that, a new investigation starts.
- An incident opened during an outage covers it, and an older one that nobody closed doesn't. If both investigation slots are taken, the new one waits for a free slot.

### Investigations

Each step of `IncidentWorkflow` is a `step.do`, so its result is stored and the workflow resumes from the last finished step if the Worker restarts. Progress from each step shows up live in the Incidents panel. DNS is asked up to 3 times if the resolver fails, and HTTP probes are skipped if the name doesn't resolve.

If a workflow dies without reporting back, the agent notices: it asks Workflows about any investigation older than 5 minutes, marks the dead ones failed, and frees their slot. A failed automatic investigation is tried once more.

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

Triage (`src/server/analysis.ts`) judges all the probes together and suggests a severity. It knows symptoms, not business impact, so treat the severity as a starting point.

| Severity | When | Categories |
| --- | --- | --- |
| SEV1 | Every probe failed, or the name doesn't resolve | DNS, unreachable, TLS, origin error behind Cloudflare, other 5xx |
| SEV2 | Some probes failed and others got an answer | Flapping |
| SEV3 | Up, but something is off | 4xx, or slow: a median over 2 seconds, or over 3 times this session's usual latency |
| None | Not an incident | Healthy, rate-limited, inconclusive (this app's own limit stopped the probes) |

If the LLM call fails or takes over a minute, a report written by the rules is saved instead.

<p align="center">
<img src="docs/report.png" width="90%" alt="An incident report written by Llama 3.3 for a domain that returns NXDOMAIN" />
<br />
<sub>A report from the live app for a domain that doesn't resolve</sub>
</p>

## Rate limiting

Rate limits come up in both directions.

**When a site rate-limits the app.** Large sites often answer requests from cloud IP ranges with HTTP 429, and Cloudflare Workers share those ranges. An early version treated anything outside 2xx and 3xx as "down", so the live app told me google.com was down when Google had answered in milliseconds. A 429, or a 403/503 with `cf-mitigated: challenge`, now means the server is reachable and refused an automated request:

- The HTTP check marks the result `throttled` and reads `Retry-After`.
- The chat tool leads with a verdict such as "UP. The server answered but refused this automated probe (HTTP 429 Too Many Requests). That is rate limiting, not an outage." The system prompt also tells the model never to call a 429 down.
- Monitors back off, as described above.
- Triage reports `rate-limited`, with no severity, when every probe was refused. When only some were, they count as answers, so the site isn't called unreachable. Investigations stop probing after the first 429, since more probes only add load.
- Uptime and latency stats leave rate-limited checks out, because they measured nothing.

The probe still identifies itself honestly in its User-Agent. Pretending to be a browser to get past a site's bot rules would be the wrong fix.

**When the app limits its visitors.** Each limit is counted by a small Durable Object, `RateLimiter`, with one instance per rule and key. It keeps a sliding-window log of recent hits, so the count is exact and global, and an alarm clears its storage once the window is empty.

| Rule | Counted per | Limit | Protects |
| --- | --- | --- | --- |
| `host` | target hostname | 30 requests a minute from all sessions together, redirect hops and edge traces included. 10 of them are kept for scheduled checks. | Other people's sites |
| `site` | registrable domain, so subdomains share it | 60 a minute, 20 of them kept for scheduled checks | Sites with wildcard DNS |
| `probe` | visitor | 30 checks a minute, on any host | Everyone else's share |
| `ai` | visitor | 30 model calls a minute. Each step of a chat reply counts, and so does each voice clip. | Workers AI quota |
| `aiVisitorDaily` | visitor | 30 model calls per UTC day, including the reports of investigations they started or whose monitor they added. | Everyone else's share of the day |
| `aiDaily` | whole app | 90 model calls per UTC day, reports included. After that, chat and voice say when they are back, and the rules write the reports. | The free Workers AI quota of 10,000 neurons a day. A typical call uses about 100. |
| `investigation` | visitor | 5 a minute, started by hand or in chat | Workflow runs |
| `autoInvestigation` | visitor who added the monitor | 20 a day | Workflow runs with nobody watching |
| `monitor` | visitor | 30 new monitors a day | Scheduled traffic |

A visitor is an IPv4 address or an IPv6 /64, from `CF-Connecting-IP`, so the limits follow someone across sessions. A chat check reuses a result for the same URL from the last 15 seconds, since the model sometimes asks twice. A visitor over a limit is told which one and when to try again.

When this app's own limit stops a scheduled check, the check is skipped and tried again a minute later. It never counts as a failure, and the panel shows "Not checked recently" if that goes on. If the limiter itself fails, the request goes through, so a limiter problem can't take the app down.

I first used the [Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) binding. Its counts are approximate and kept separately in each Cloudflare location. In production it let more than 100 requests in a few minutes through a limit of 15 a minute, all from one IP, where at most 15 in any minute should pass. A limit like "30 probes per host across all sessions" is meant to be global anyway, which is the case Cloudflare's docs point to Durable Objects for. The cost is one Durable Object call per limited request.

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

To try it without `wrangler login`, run `OFFLINE=1 npm run dev`. It still needs the internet, because the checks go out from your machine. Chat replies will fail with a clear error, but monitors, investigations and reports work (reports fall back to the rule-based version).

| Command | What it does |
| --- | --- |
| `npm test` | 220 unit tests |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run deploy` | `vite build && wrangler deploy` to your own account |

The tests run in Node and need no Cloudflare account:

- The real `RateLimiter` runs over in-memory storage, with `cloudflare:workers` aliased to a small stub.
- The real `SreAgent` runs over a small stand-in for the Agents SDK base class, with a real in-memory SQLite database.
- The real `IncidentWorkflow` runs with steps that execute immediately, a stubbed network and a stubbed model.

Durable step storage, scheduling and the model's answers only exist on Cloudflare, so those are checked against the deployed app. GitHub Actions runs the typecheck, tests and build on every push to `main` and every pull request.

## Design notes

**Triage**

- **Rules run before the LLM.** They decide the category and suggested severity, and the model explains them. That keeps the report tied to measured values and gives a useful fallback.
- **One vantage point.** All measurements come from the colo the agent or workflow runs in, not from a global probe network, so "down" means down from there. Each check that gets a response reports its colo. One that gets none can't.
- **Cloudflare writes some of the headers and errors itself.** A Worker's `fetch()` response carries `server: cloudflare` and `cf-ray` even when the target isn't on Cloudflare. I found this when the live app called github.com and google.com "served by Cloudflare", so `edge_trace` alone decides whether a host is proxied, and a failed trace means "unknown", not "no". The same goes for HTTP 520 to 530: an expired certificate on any site shows up as a 526, so the report only talks about an origin behind Cloudflare when the trace says there is one.
- **Latency covers the site's own requests**, not the rate limiter calls between them. Checks also skip caches, since a cached copy would hide an outage.

**The model**

- **Llama sometimes writes its tool calls as text.** On Workers AI it often answered a prompt that needs several checks with the calls as JSON in the reply, so no check ran. The chat holds back a reply that starts like that and runs the calls it contains. A broken one becomes a short error with a retry button. Some backends also refuse a history where one turn made several calls, so earlier calls are sent back one at a time.

**Safety**

- **Targets are restricted** to public hostnames over http or https on ports 80, 443, 8080 or 8443. IP addresses (shorthand such as `127.1` included), `localhost`, `.local`, `.internal` and similar names are refused, and so are URLs with credentials. Every redirect is re-checked against the same rules. Response bodies are never read, except for the small `/cdn-cgi/trace` text.
- **A checked site can try to talk to the model** through TXT records, headers, redirect URLs or its trace page. That text is stripped of control characters and cut short before it reaches the chat or the report, both prompts say to treat it as data, and the UI never loads images from a reply. This lowers the risk but can't remove it. The tools can only check public hosts and manage this session's monitors.
- **Clients can't write agent state.** The Agents SDK allows it by default, which would skip the URL checks and limits, so `SreAgent` rejects it in `validateStateChange`.
- **There is no login.** A session is a random ID in `localStorage` that names the Durable Object, so anyone who has the ID could connect to it. That's fine for a demo. A real deployment would put Cloudflare Access or proper auth in front.

**Limits**

- **Per session:** 5 monitors, 2 investigations at once, 20 incidents, 80 chat messages and 7 days of check history. The rate limits apply on top.
- **Model context:** Llama 3.3 on Workers AI has a 24k-token window. Tool results are trimmed to the fields that matter, older tool calls are pruned, and a message over 8,000 characters is refused in the browser and cut on the server.

**Voice**

- **Whisper instead of the Web Speech API.** Web Speech sends audio to the browser vendor's speech service: it worked on my phone but failed on a desktop Chrome, and Firefox doesn't have it. Clips are capped at 30 seconds in the browser and 750 KB on the server. `/api/transcribe` refuses other sites' pages and requests with no `Origin`. A script can fake that header, so the rate limits are what caps the cost.

<details>
<summary><b>Project layout</b></summary>

```
src/
  server/
    index.ts        Worker entry: /healthz, /api/transcribe, routeAgentRequest
    context.ts      fits the chat history into the model's context window
    transcribe.ts   /api/transcribe: voice clips to Whisper, with origin, size and rate checks
    agent.ts        SreAgent: chat, state, SQLite, scheduler, workflow callbacks
    workflow.ts     IncidentWorkflow
    tools.ts        tool definitions for the LLM
    toolcalls.ts    runs tool calls that Llama writes as text
    diagnostics.ts  DNS over HTTPS, HTTP check, edge trace
    analysis.ts     triage rules and fallback report
    monitoring.ts   monitor status and state changes, backoff, HTTP verdict, sliding window
    ratelimit.ts    RateLimiter Durable Object and the limit rules
    prompts.ts      every runtime prompt sent to the LLM
    stats.ts        uptime and percentile summaries
    validate.ts     target validation
  client/           React UI (chat, voice, ops panel, report viewer)
  shared/           types and limits shared by the Worker and the UI
test/               Vitest unit tests (Node, no Cloudflare account needed)
docs/               screenshots used in this README
wrangler.jsonc      bindings: AI, Durable Objects, Workflow, assets
```

</details>

## License

[MIT](LICENSE)
