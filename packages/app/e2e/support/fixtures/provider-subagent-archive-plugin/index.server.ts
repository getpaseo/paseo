import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
} from "@getpaseo/plugin/server/provider";

const CAPABILITIES = [
  "prompt.message",
  "session.configure",
  "session.persistence",
  "session.subsession",
] as const;

interface TestSession {
  cwd: string;
  turn: number;
  finishedChildId: string | null;
  runningChildId: string | null;
}

function emitFinishedChild(
  emit: (event: ProviderEvent) => void,
  input: {
    sessionId: string;
    parentSessionId: string;
    cwd: string;
    title: string;
    description: string;
    text: string;
  },
): void {
  emit({
    type: "session.opened",
    sessionId: input.sessionId,
    parentSessionId: input.parentSessionId,
    capabilities: [],
    restoration: "parent",
    title: input.title,
    description: input.description,
    cwd: input.cwd,
  });
  emit({
    type: "session.turn",
    sessionId: input.sessionId,
    turnId: `${input.sessionId}-turn-1`,
    state: "started",
  });
  emit({
    type: "timeline.item",
    sessionId: input.sessionId,
    item: {
      type: "assistant_message",
      id: `${input.sessionId}-msg-1`,
      text: input.text,
    },
  });
  emit({
    type: "session.turn",
    sessionId: input.sessionId,
    turnId: `${input.sessionId}-turn-1`,
    state: "completed",
  });
}

function emitRunningChild(
  emit: (event: ProviderEvent) => void,
  input: {
    sessionId: string;
    parentSessionId: string;
    cwd: string;
    title: string;
    description: string;
  },
): void {
  emit({
    type: "session.opened",
    sessionId: input.sessionId,
    parentSessionId: input.parentSessionId,
    capabilities: [],
    restoration: "parent",
    title: input.title,
    description: input.description,
    cwd: input.cwd,
  });
  emit({
    type: "session.turn",
    sessionId: input.sessionId,
    turnId: `${input.sessionId}-turn-1`,
    state: "started",
  });
}

function createConnection(capabilities: readonly string[]): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, TestSession>();
  let closed = false;
  const emit = (event: ProviderEvent) => {
    if (closed) return;
    for (const listener of listeners) listener(event);
  };

  return {
    version: 1,
    capabilities,
    async send(input: ProviderInput) {
      if (closed) throw new Error("Provider connection is closed");
      queueMicrotask(() => {
        if (closed) return;
        switch (input.type) {
          case "catalog":
            emit({
              type: "catalog",
              requestId: input.requestId,
              catalog: {
                models: [{ id: "default", label: "Default" }],
                modes: [{ id: "default", label: "Default" }],
                defaultModel: "default",
                defaultMode: "default",
              },
            });
            return;
          case "sessions":
            emit({
              type: "sessions",
              requestId: input.requestId,
              sessions: [],
            });
            return;
          case "session.open": {
            const persistence = input.persistence ?? {
              version: 1,
              data: { nativeSessionId: input.sessionId },
            };
            sessions.set(input.sessionId, {
              cwd: input.config.cwd,
              turn: 0,
              finishedChildId: null,
              runningChildId: null,
            });
            emit({
              type: "session.opened",
              requestId: input.requestId,
              sessionId: input.sessionId,
              capabilities,
              restoration: "core",
              persistence,
              title: input.config.title,
              cwd: input.config.cwd,
            });
            emit({
              type: "session.ready",
              requestId: input.requestId,
              sessionId: input.sessionId,
            });
            return;
          }
          case "session.configure":
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          case "session.close":
            sessions.delete(input.sessionId);
            emit({ type: "session.closed", sessionId: input.sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          case "session.prompt": {
            const session = sessions.get(input.sessionId);
            if (!session) return;
            session.turn += 1;
            const turnId = `turn-${session.turn}`;
            const promptText =
              input.prompt.input.type === "message"
                ? input.prompt.input.content
                    .filter((part) => part.type === "text")
                    .map((part) => part.text)
                    .join("\n")
                : "";

            emit({
              type: "timeline.item",
              sessionId: input.sessionId,
              item: {
                type: "user_message",
                id: `user-${session.turn}`,
                text: promptText,
                clientMessageId: input.prompt.clientMessageId,
              },
            });
            emit({
              type: "session.prompt_result",
              sessionId: input.sessionId,
              clientMessageId: input.prompt.clientMessageId,
              result: { type: "turn", turnId },
            });
            emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "started" });

            if (promptText.includes("spawn-mixed")) {
              const finishedId = `${input.sessionId}-prov-finished`;
              const runningId = `${input.sessionId}-prov-running`;
              session.finishedChildId = finishedId;
              session.runningChildId = runningId;
              emitFinishedChild(emit, {
                sessionId: finishedId,
                parentSessionId: input.sessionId,
                cwd: session.cwd,
                title: "Explore",
                description: "Finished provider child",
                text: "Finished provider transcript",
              });
              emitRunningChild(emit, {
                sessionId: runningId,
                parentSessionId: input.sessionId,
                cwd: session.cwd,
                title: "Worker",
                description: "Running provider child",
              });
            } else if (promptText.includes("resume-finished") && session.finishedChildId) {
              emit({
                type: "session.turn",
                sessionId: session.finishedChildId,
                turnId: `${session.finishedChildId}-resume`,
                state: "started",
              });
            } else if (promptText.includes("spawn-nested")) {
              const parentChildId = `${input.sessionId}-prov-nested-parent`;
              const grandchildId = `${input.sessionId}-prov-grandchild`;
              emit({
                type: "session.opened",
                sessionId: parentChildId,
                parentSessionId: input.sessionId,
                capabilities: ["session.subsession"],
                restoration: "parent",
                title: "Planner",
                description: "Parent provider child",
                cwd: session.cwd,
              });
              emit({
                type: "session.turn",
                sessionId: parentChildId,
                turnId: `${parentChildId}-turn-1`,
                state: "started",
              });
              emit({
                type: "timeline.item",
                sessionId: parentChildId,
                item: {
                  type: "assistant_message",
                  id: `${parentChildId}-msg-1`,
                  text: "Parent provider child transcript",
                },
              });
              emitFinishedChild(emit, {
                sessionId: grandchildId,
                parentSessionId: parentChildId,
                cwd: session.cwd,
                title: "Research",
                description: "Nested finished grandchild",
                text: "Nested grandchild transcript",
              });
              emit({
                type: "session.turn",
                sessionId: parentChildId,
                turnId: `${parentChildId}-turn-1`,
                state: "completed",
              });
            }

            emit({
              type: "timeline.item",
              sessionId: input.sessionId,
              item: {
                type: "assistant_message",
                id: `assistant-${session.turn}`,
                text: `Ack: ${promptText}`,
              },
            });
            emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "completed" });
            return;
          }
          default:
            if ("requestId" in input && typeof input.requestId === "string") {
              emit({ type: "request.completed", requestId: input.requestId });
            }
        }
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      sessions.clear();
      listeners.clear();
    },
  };
}

export default function contribute(server: PluginServerContext) {
  server.registerProvider({
    id: "provider-subagent-archive-test",
    label: "Provider Subagent Archive Test",
    description: "Deterministic provider for subagent archival E2E tests",
    async connect(request) {
      return createConnection(negotiateProviderCapabilities(request.capabilities, CAPABILITIES));
    },
  });
  return () => {};
}
