import { useAgentChat } from "@cloudflare/ai-chat/react";
import { useAgent } from "agents/react";
import { useCallback, useMemo, useState } from "react";
import type { SreAgent } from "../server/agent";
import type { AgentState, AlertMessage } from "../shared/types";
import { PulseIcon, Chat } from "./components/Chat";
import { OpsPanel, type OpsActions } from "./components/OpsPanel";
import { cx, loadSessionId, resetSessionId } from "./lib";

interface Toast extends Omit<AlertMessage, "type"> {
  id: number;
}

export function App() {
  const [sessionId, setSessionId] = useState(loadSessionId);
  // Remount everything when the session changes so hooks reconnect cleanly.
  return (
    <Session
      key={sessionId}
      sessionId={sessionId}
      onNewSession={() => setSessionId(resetSessionId())}
    />
  );
}

function Session({ sessionId, onNewSession }: { sessionId: string; onNewSession: () => void }) {
  const [connected, setConnected] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const pushToast = useCallback((t: Omit<Toast, "id">) => {
    const id = Date.now() + Math.random();
    setToasts((all) => [...all.slice(-3), { ...t, id }]);
    setTimeout(() => setToasts((all) => all.filter((x) => x.id !== id)), t.level === "critical" ? 12_000 : 6_000);
  }, []);

  const agent = useAgent<SreAgent, AgentState>({
    agent: "SreAgent",
    name: sessionId,
    onOpen: () => setConnected(true),
    onClose: () => setConnected(false),
    onMessage: (event: MessageEvent) => {
      // Chat protocol frames share this socket. Only our alerts are handled here.
      try {
        const data = JSON.parse(String(event.data)) as Partial<AlertMessage>;
        if (data.type === "alert" && data.title) {
          pushToast({ level: data.level ?? "info", title: data.title, detail: data.detail });
        }
      } catch {
        // not JSON
      }
    }
  });

  const { messages, sendMessage, clearHistory, status, stop, error, regenerate, clearError } =
    useAgentChat({ agent });
  const busy = status === "submitted" || status === "streaming";

  const actions: OpsActions = useMemo(
    () => ({
      addMonitor: (url, interval) => agent.stub.addMonitor(url, interval),
      removeMonitor: (id) => agent.stub.removeMonitor(id),
      checkNow: (id) => agent.stub.checkNow(id),
      investigate: (url, symptom) => agent.stub.startInvestigation(url, symptom, "ui"),
      resolveIncident: (id) => agent.stub.resolveIncident(id),
      getReport: (id) => agent.stub.getIncidentReport(id),
      getRecentChecks: (url) => agent.stub.getRecentChecks(url, 30)
    }),
    [agent]
  );

  const onError = useCallback(
    (message: string) => pushToast({ level: "warning", title: "Request failed", detail: message }),
    [pushToast]
  );

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex items-center gap-2 border-b border-zinc-800 px-4 py-3 sm:gap-3 sm:px-6">
        <div className="flex size-8 items-center justify-center rounded-lg bg-orange-500/15 text-orange-300">
          <PulseIcon size={18} />
        </div>
        <div className="min-w-0">
          <h1 className="truncate text-sm font-semibold text-zinc-100">Edge SRE Copilot</h1>
          <p className="hidden truncate text-xs text-zinc-500 sm:block">
            Llama 3.3 on Workers AI · Agents SDK · Durable Objects · Workflows
          </p>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <span
            className={cx(
              "flex items-center gap-1.5 rounded-full px-2 py-1 text-xs",
              connected ? "text-emerald-400" : "text-zinc-500"
            )}
            title={`Session ${sessionId}`}
          >
            <span className={cx("size-1.5 rounded-full", connected ? "bg-emerald-400" : "bg-zinc-600")} />
            <span className="hidden sm:inline">{connected ? "connected" : "connecting…"}</span>
          </span>
          <button
            onClick={clearHistory}
            className="whitespace-nowrap rounded-md border border-zinc-800 px-2.5 py-1 text-xs text-zinc-400 hover:border-zinc-600 hover:text-zinc-200"
          >
            Clear<span className="hidden sm:inline"> chat</span>
          </button>
          <button
            onClick={onNewSession}
            className="whitespace-nowrap rounded-md border border-zinc-800 px-2.5 py-1 text-xs text-zinc-400 hover:border-zinc-600 hover:text-zinc-200"
            title="Start over with a fresh agent (new Durable Object)"
          >
            New session
          </button>
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <Chat
          messages={messages}
          busy={busy}
          error={error?.message ?? null}
          onSend={(text) => {
            clearError();
            void sendMessage({ text });
          }}
          onRetry={() => {
            clearError();
            void regenerate();
          }}
          onStop={stop}
        />
        <OpsPanel state={agent.state} actions={actions} onError={onError} />
      </main>

      <div className="pointer-events-none fixed right-4 bottom-20 z-40 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={cx(
              "pointer-events-auto rounded-lg border bg-zinc-900/95 px-4 py-3 shadow-xl backdrop-blur",
              t.level === "critical" && "border-red-500/50",
              t.level === "warning" && "border-amber-500/50",
              t.level === "success" && "border-emerald-500/50",
              t.level === "info" && "border-zinc-700"
            )}
          >
            <p className="text-sm font-medium text-zinc-100">{t.title}</p>
            {t.detail && <p className="mt-0.5 text-xs text-zinc-400">{t.detail}</p>}
          </div>
        ))}
      </div>
    </div>
  );
}
