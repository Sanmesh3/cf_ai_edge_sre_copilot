import { routeAgentRequest } from "agents";
import { transcribe } from "./transcribe";

export { SreAgent } from "./agent";
export { RateLimiter } from "./ratelimit";
export { IncidentWorkflow } from "./workflow";

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);

    // Health endpoint that reports which Cloudflare colo served the request.
    if (url.pathname === "/healthz") {
      return Response.json({
        ok: true,
        colo: (request.cf?.colo as string | undefined) ?? null,
        time: new Date().toISOString()
      });
    }

    if (url.pathname === "/api/transcribe") return transcribe(request, env);

    // /agents/sre-agent/<session-id> -> the SreAgent Durable Object
    return (
      (await routeAgentRequest(request, env)) ??
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
