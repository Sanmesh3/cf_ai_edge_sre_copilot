import { useAgentChat } from "@cloudflare/ai-chat/react";
import { useAgent } from "agents/react";
import { X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { SreAgent } from "../server/agent";
import type { AgentState, AlertMessage } from "../shared/types";
import { Chat } from "./components/Chat";
import { OpsPanel, type OpsActions } from "./components/OpsPanel";
import { Button, Colo, Dot, PulseMark, type Tone } from "./components/ui";
import { cx, loadSessionId, resetSessionId, useNearestColo } from "./lib";

const TOAST_TONE: Record<AlertMessage["level"], Tone> = {
  info: "neutral",
  success: "ok",
  warning: "warn",
  critical: "bad"
};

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
  // Small screens show one pane at a time. Wide screens always show both.
  const [pane, setPane] = useState<"chat" | "ops">("chat");
  const colo = useNearestColo();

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

  const watching = agent.state?.monitors.length ?? 0;

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line px-4 sm:px-6">
        <PulseMark />
        <h1 className="truncate text-base font-medium text-ink">Edge SRE Copilot</h1>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <span className="mr-2 flex items-center gap-2 text-[13px] text-ink-2" title={`Session ${sessionId}`}>
            <Dot tone={connected ? "ok" : "neutral"} />
            <span className="hidden sm:inline">{connected ? "Connected" : "Connecting"}</span>
            {connected && colo && <Colo code={colo} title={`You reach Cloudflare through its ${colo} data center`} />}
          </span>
          <Button quiet onClick={clearHistory}>
            Clear<span className="-ml-1 hidden sm:inline">chat</span>
          </Button>
          <Button quiet onClick={onNewSession} title="Start over with no chat, monitors or incidents">
            New<span className="-ml-1 hidden sm:inline">session</span>
          </Button>
        </div>
      </header>

      <nav aria-label="Panes" className="flex shrink-0 gap-1 border-b border-line p-2 lg:hidden">
        {(["chat", "ops"] as const).map((p) => (
          <button
            key={p}
            onClick={() => setPane(p)}
            aria-current={pane === p ? "page" : undefined}
            className={cx(
              "h-10 flex-1 rounded-lg text-sm transition-colors",
              pane === p ? "bg-raised text-ink" : "text-ink-2"
            )}
          >
            {p === "chat" ? "Chat" : "Monitors"}
            {p === "ops" && watching > 0 && <span className="ml-2 font-mono text-xs text-ink-3">{watching}</span>}
          </button>
        ))}
      </nav>

      <main className="flex min-h-0 flex-1">
        <Chat
          messages={messages}
          visible={pane === "chat"}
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
        <OpsPanel state={agent.state} visible={pane === "ops"} actions={actions} onError={onError} />
      </main>

      <div
        role="status"
        // Below the tabs on small screens, over the chat and clear of the monitors on wide ones.
        className="pointer-events-none fixed top-32 right-4 z-40 flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2 lg:top-18 lg:right-[416px]"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            className="enter pointer-events-auto flex gap-3 rounded-xl border border-line-strong bg-raised p-4 shadow-lg shadow-black/30"
          >
            <Dot tone={TOAST_TONE[t.level]} className="mt-1.5" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium break-words text-ink">{t.title}</p>
              {t.detail && <p className="mt-1 text-[13px] leading-5 break-words text-ink-2">{t.detail}</p>}
            </div>
            <Button
              quiet
              onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}
              aria-label="Dismiss"
              className="-mt-1.5 -mr-2 px-2"
            >
              <X size={16} strokeWidth={1.5} aria-hidden />
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}
