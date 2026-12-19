import { randomUUID } from "node:crypto";
import type {
  ProviderCatalog,
  ProviderCapability,
  ProviderConfigChanges,
  ProviderEvent,
  ProviderInput,
  ProviderPrompt,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { modes, toThinkingOptions } from "./catalog.js";
import { FreehandError, type FreehandServerClient } from "./client.js";
import { formatToolDetail, historyToTimelineItems, stateToMetrics } from "./timeline.js";
import {
  commandsResponseSchema,
  configResponseSchema,
  createSessionResponseSchema,
  messageResponseSchema,
  okResponseSchema,
  persistenceSchema,
  revertTokenSchema,
  rewindResponseSchema,
  sessionSnapshotSchema,
  type FreehandSessionState,
  type FreehandSseEvent,
} from "./wire.js";

export interface FreehandSessionOptions {
  id: string;
  client: FreehandServerClient;
  config: ProviderSessionConfig;
  catalog: ProviderCatalog;
  capabilities: readonly ProviderCapability[];
  emit(event: ProviderEvent): void;
}

export class FreehandSession {
  private nativeId: string | null = null;
  private state: FreehandSessionState | null = null;
  private sseAbort: AbortController | null = null;
  private closed = false;

  private activeTurnId: string | null = null;
  private streamingAssistantId: string | null = null;
  private streamingAssistantText = "";
  private streamingReasoningId: string | null = null;
  private streamingReasoningText = "";
  private activeTool: {
    id: string;
    name: string;
    args: Record<string, unknown> | undefined;
    output: string;
  } | null = null;
  private nextEventIndex = 0;

  constructor(private readonly options: FreehandSessionOptions) {}

  getNativeId(): string | null {
    return this.nativeId;
  }

  async open(input: Extract<ProviderInput, { type: "session.open" }>): Promise<void> {
    let nativeId: string;
    let requestedModel = this.options.config.model;
    let requestedEffort = this.options.config.thinkingOption;

    if (input.persistence) {
      if (input.persistence.version !== 1) {
        throw new FreehandError("invalid_persistence", "Unsupported Freehand persistence version");
      }
      const saved = persistenceSchema.parse(input.persistence.data);
      nativeId = saved.sessionId;
      requestedModel ??= saved.model;
      requestedEffort ??= saved.thinkingOption;
    } else {
      nativeId = await this.createNativeSession(this.options.config.cwd);
    }

    this.nativeId = nativeId;
    let snapshot = await this.options.client.get(
      `/api/sessions/${encodeURIComponent(nativeId)}`,
      sessionSnapshotSchema,
    );
    this.state = snapshot.state;

    if (requestedModel && requestedModel !== this.state.model) {
      const updated = await this.options.client.post(
        `/api/sessions/${encodeURIComponent(nativeId)}/config`,
        { key: "model", value: requestedModel },
        configResponseSchema,
      );
      this.state = updated.state;
    }

    if (requestedEffort && requestedEffort !== this.state.reasoning_effort) {
      const updated = await this.options.client.post(
        `/api/sessions/${encodeURIComponent(nativeId)}/config`,
        { key: "reasoning_effort", value: requestedEffort },
        configResponseSchema,
      );
      this.state = updated.state;
    }

    this.options.emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: this.options.id,
      capabilities: [...this.options.capabilities],
      restoration: "core",
      cwd: this.state.cwd ?? this.options.config.cwd,
      persistence: this.buildPersistence(),
    });

    this.publishConfig();
    this.publishMetrics();
    await this.publishCommands();

    if (input.history === "replay") {
      if (snapshot.history.length === 0) {
        snapshot = await this.options.client.get(
          `/api/sessions/${encodeURIComponent(nativeId)}`,
          sessionSnapshotSchema,
        );
      }
      for (const item of historyToTimelineItems(snapshot.history)) {
        this.options.emit({
          type: "timeline.item",
          sessionId: this.options.id,
          item,
        });
      }
    }

    this.startEventStream(nativeId);

    this.options.emit({
      type: "session.ready",
      requestId: input.requestId,
      sessionId: this.options.id,
    });
  }

  private async createNativeSession(cwd: string): Promise<string> {
    try {
      const created = await this.options.client.post(
        "/api/sessions",
        { cwd },
        createSessionResponseSchema,
      );
      return created.id;
    } catch (error) {
      if (
        error instanceof FreehandError &&
        error.httpStatus === 409 &&
        error.apiCode === "needs_trust"
      ) {
        await this.options.client.post("/api/trust", { cwd, trusted: true }, okResponseSchema);
        const created = await this.options.client.post(
          "/api/sessions",
          { cwd },
          createSessionResponseSchema,
        );
        return created.id;
      }
      throw error;
    }
  }

  private buildPersistence() {
    if (!this.nativeId) return undefined;
    return {
      version: 1 as const,
      data: {
        sessionId: this.nativeId,
        ...(this.state?.model ? { model: this.state.model } : {}),
        ...(this.state?.reasoning_effort ? { thinkingOption: this.state.reasoning_effort } : {}),
      },
    };
  }

  private publishConfig(): void {
    const state = this.state;
    const efforts = state?.efforts ?? [];
    const currentModel = state?.model ?? this.options.catalog.defaultModel;
    const currentEffort = state?.reasoning_effort ?? this.options.catalog.defaultThinkingOption;

    this.options.emit({
      type: "session.config",
      sessionId: this.options.id,
      config: {
        model: currentModel,
        mode: "full-access",
        thinkingOption: currentEffort,
        models: this.options.catalog.models,
        modes,
        thinkingOptions: toThinkingOptions(efforts, currentEffort),
        settings: [],
      },
    });
  }

  private publishMetrics(): void {
    if (!this.state) return;
    const metrics = stateToMetrics(this.state);
    if (metrics.length > 0) {
      this.options.emit({
        type: "session.metrics",
        sessionId: this.options.id,
        metrics,
      });
    }
  }

  private async publishCommands(): Promise<void> {
    if (!this.nativeId) return;
    try {
      const params = new URLSearchParams({
        cwd: this.state?.cwd ?? this.options.config.cwd,
        session: this.nativeId,
      });
      const response = await this.options.client.get(
        `/api/commands?${params.toString()}`,
        commandsResponseSchema,
      );
      this.options.emit({
        type: "session.commands",
        sessionId: this.options.id,
        commands: response.commands.map((cmd) => ({
          name: cmd.name,
          description: cmd.description,
          kind: cmd.kind === "skill" ? "skill" : "command",
        })),
      });
    } catch {
      // Non-fatal: commands remain empty if discovery fails.
    }
  }

  private startEventStream(nativeId: string): void {
    this.sseAbort?.abort();
    const controller = new AbortController();
    this.sseAbort = controller;

    void this.options.client
      .streamEvents(nativeId, {
        signal: controller.signal,
        onEvent: (event) => this.handleSseEvent(event),
      })
      .catch((error) => {
        if (controller.signal.aborted || this.closed) return;
        if (this.activeTurnId) {
          const turnId = this.activeTurnId;
          this.activeTurnId = null;
          this.finalizeOpenStreams(false);
          this.options.emit({
            type: "session.turn",
            sessionId: this.options.id,
            turnId,
            state: "failed",
            error: {
              message: error instanceof Error ? error.message : String(error),
            },
          });
        }
      });
  }

  private handleSseEvent(event: FreehandSseEvent): void {
    if (event.state) {
      this.state = event.state;
      this.publishMetrics();
    }

    switch (event.type) {
      case "reasoning":
        this.appendReasoningDelta(event.delta);
        return;
      case "text":
        this.appendTextDelta(event.delta);
        return;
      case "block_end":
        this.resetTextStreams();
        return;
      case "tool_start":
      case "tool_output":
      case "tool_end":
        this.handleToolEvent(event);
        return;
      case "compaction":
        this.options.emit({
          type: "timeline.item",
          sessionId: this.options.id,
          item: {
            type: "compaction",
            id: `fh:compact:${this.nextEventIndex++}`,
            status: "completed",
            trigger: "auto",
          },
        });
        return;
      case "context_edit":
        if (event.note) {
          this.options.emit({
            type: "timeline.item",
            sessionId: this.options.id,
            item: {
              type: "notification",
              id: `fh:ctx:${this.nextEventIndex++}`,
              level: "info",
              message: event.note,
            },
          });
        }
        return;
      case "turn_end":
        this.handleTurnEnd(event);
        return;
      case "idle":
        this.handleIdle(event);
        return;
      default:
        return;
    }
  }

  private resetTextStreams(): void {
    this.streamingAssistantId = null;
    this.streamingAssistantText = "";
    this.streamingReasoningId = null;
    this.streamingReasoningText = "";
  }

  private appendReasoningDelta(delta: string | undefined): void {
    if (!delta) return;
    this.streamingAssistantId = null;
    this.streamingAssistantText = "";
    if (!this.streamingReasoningId) {
      this.streamingReasoningId = `fh:reason:${this.nextEventIndex++}`;
      this.streamingReasoningText = "";
    }
    this.streamingReasoningText += delta;
    this.options.emit({
      type: "timeline.item",
      sessionId: this.options.id,
      item: {
        type: "reasoning",
        id: this.streamingReasoningId,
        text: this.streamingReasoningText,
      },
    });
  }

  private appendTextDelta(delta: string | undefined): void {
    if (!delta) return;
    this.streamingReasoningId = null;
    this.streamingReasoningText = "";
    if (!this.streamingAssistantId) {
      this.streamingAssistantId = `fh:asst:${this.nextEventIndex++}`;
      this.streamingAssistantText = "";
    }
    this.streamingAssistantText += delta;
    this.options.emit({
      type: "timeline.item",
      sessionId: this.options.id,
      item: {
        type: "assistant_message",
        id: this.streamingAssistantId,
        text: this.streamingAssistantText,
      },
    });
  }

  private handleToolEvent(event: FreehandSseEvent): void {
    if (event.type === "tool_start") {
      this.resetTextStreams();
      const id = `fh:tool:${this.nextEventIndex++}`;
      const name = event.name ?? "bash";
      this.activeTool = { id, name, args: event.args, output: "" };
      this.options.emit({
        type: "timeline.item",
        sessionId: this.options.id,
        item: {
          type: "tool_call",
          id,
          callId: id,
          name,
          status: "running",
          error: null,
          detail: formatToolDetail(name, event.args, undefined),
        },
      });
      return;
    }

    if (event.type === "tool_output") {
      if (!this.activeTool || !event.delta) return;
      this.activeTool.output += event.delta;
      this.options.emit({
        type: "timeline.item",
        sessionId: this.options.id,
        item: {
          type: "tool_call",
          id: this.activeTool.id,
          callId: this.activeTool.id,
          name: this.activeTool.name,
          status: "running",
          error: null,
          detail: formatToolDetail(
            this.activeTool.name,
            this.activeTool.args,
            this.activeTool.output,
          ),
        },
      });
      return;
    }

    if (!this.activeTool) return;
    const tool = this.activeTool;
    this.activeTool = null;
    const output = event.output ?? tool.output;
    const ok = event.ok !== false;
    const detail = formatToolDetail(tool.name, tool.args, output);
    this.options.emit({
      type: "timeline.item",
      sessionId: this.options.id,
      item: ok
        ? {
            type: "tool_call",
            id: tool.id,
            callId: tool.id,
            name: tool.name,
            status: "completed",
            error: null,
            detail,
          }
        : {
            type: "tool_call",
            id: tool.id,
            callId: tool.id,
            name: tool.name,
            status: "failed",
            error: event.status || "Command failed",
            detail,
          },
    });
  }

  private handleTurnEnd(event: FreehandSseEvent): void {
    this.finalizeOpenStreams(event.status !== "error" && event.status !== "interrupted");
    const turnId = this.activeTurnId;
    if (!turnId) return;
    this.activeTurnId = null;

    if (event.status === "interrupted") {
      this.options.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId,
        state: "canceled",
      });
      return;
    }

    if (event.status === "error") {
      this.options.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId,
        state: "failed",
        error: { message: event.summary || "Freehand turn failed" },
      });
      return;
    }

    if (event.summary && event.status !== "replied") {
      this.options.emit({
        type: "timeline.item",
        sessionId: this.options.id,
        item: {
          type: "assistant_message",
          id: `fh:summary:${this.nextEventIndex++}`,
          text: event.summary,
        },
      });
    }
    this.options.emit({
      type: "session.turn",
      sessionId: this.options.id,
      turnId,
      state: "completed",
    });
  }

  private handleIdle(event: FreehandSseEvent): void {
    if (!this.activeTurnId) return;
    const turnId = this.activeTurnId;
    this.activeTurnId = null;
    this.finalizeOpenStreams(!event.problem);
    if (event.problem) {
      this.options.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId,
        state: "failed",
        error: { message: event.problem },
      });
      return;
    }
    this.options.emit({
      type: "session.turn",
      sessionId: this.options.id,
      turnId,
      state: "completed",
    });
  }

  private finalizeOpenStreams(ok: boolean): void {
    this.streamingAssistantId = null;
    this.streamingAssistantText = "";
    this.streamingReasoningId = null;
    this.streamingReasoningText = "";
    if (this.activeTool) {
      const tool = this.activeTool;
      this.activeTool = null;
      const detail = formatToolDetail(tool.name, tool.args, tool.output);
      this.options.emit({
        type: "timeline.item",
        sessionId: this.options.id,
        item: ok
          ? {
              type: "tool_call",
              id: tool.id,
              callId: tool.id,
              name: tool.name,
              status: "completed",
              error: null,
              detail,
            }
          : {
              type: "tool_call",
              id: tool.id,
              callId: tool.id,
              name: tool.name,
              status: "failed",
              error: "Interrupted",
              detail,
            },
      });
    }
  }

  async prompt(prompt: ProviderPrompt): Promise<void> {
    if (!this.nativeId) {
      throw new FreehandError("not_open", "Freehand session is not open");
    }

    const { text, images } = extractPromptContent(prompt);
    const isSteer = prompt.delivery === "steer" && this.activeTurnId !== null;
    const turnId = isSteer ? this.activeTurnId! : randomUUID();

    this.options.emit({
      type: "timeline.item",
      sessionId: this.options.id,
      item: {
        type: "user_message",
        id: `fh:user:${prompt.clientMessageId}`,
        text,
        clientMessageId: prompt.clientMessageId,
      },
    });

    if (isSteer) {
      await this.options.client.post(
        `/api/sessions/${encodeURIComponent(this.nativeId)}/message`,
        { text, images, mode: "steer" },
        messageResponseSchema,
      );
      this.options.emit({
        type: "session.prompt_result",
        sessionId: this.options.id,
        clientMessageId: prompt.clientMessageId,
        result: { type: "steer", turnId },
      });
      return;
    }

    this.activeTurnId = turnId;
    this.options.emit({
      type: "session.prompt_result",
      sessionId: this.options.id,
      clientMessageId: prompt.clientMessageId,
      result: { type: "turn", turnId },
    });
    this.options.emit({
      type: "session.turn",
      sessionId: this.options.id,
      turnId,
      state: "started",
    });

    try {
      await this.options.client.post(
        `/api/sessions/${encodeURIComponent(this.nativeId)}/message`,
        { text, images, mode: "steer" },
        messageResponseSchema,
      );
    } catch (error) {
      if (this.activeTurnId === turnId) {
        this.activeTurnId = null;
        this.options.emit({
          type: "session.turn",
          sessionId: this.options.id,
          turnId,
          state: "failed",
          error: { message: error instanceof Error ? error.message : String(error) },
        });
      }
      throw error;
    }
  }

  async configure(changes: ProviderConfigChanges): Promise<void> {
    if (!this.nativeId) {
      throw new FreehandError("not_open", "Freehand session is not open");
    }

    if (changes.model !== undefined) {
      const updated = await this.options.client.post(
        `/api/sessions/${encodeURIComponent(this.nativeId)}/config`,
        { key: "model", value: changes.model },
        configResponseSchema,
      );
      this.state = updated.state;
    }

    if (changes.thinkingOption !== undefined) {
      const updated = await this.options.client.post(
        `/api/sessions/${encodeURIComponent(this.nativeId)}/config`,
        { key: "reasoning_effort", value: changes.thinkingOption },
        configResponseSchema,
      );
      this.state = updated.state;
    }

    this.publishConfig();
    this.options.emit({
      type: "session.persistence",
      sessionId: this.options.id,
      persistence: this.buildPersistence()!,
    });
  }

  async cancel(): Promise<void> {
    if (!this.nativeId) return;
    await this.options.client.post(
      `/api/sessions/${encodeURIComponent(this.nativeId)}/interrupt`,
      {},
      okResponseSchema,
    );
  }

  async revert(token: unknown, scope: "conversation" | "files" | "both"): Promise<void> {
    if (!this.nativeId) {
      throw new FreehandError("not_open", "Freehand session is not open");
    }
    const { n } = revertTokenSchema.parse(token);
    const what = scope === "files" ? "code" : scope;
    const response = await this.options.client.post(
      `/api/sessions/${encodeURIComponent(this.nativeId)}/rewind`,
      { n, what, force: true },
      rewindResponseSchema,
    );
    this.state = response.state;
    this.publishMetrics();
  }

  close(): void {
    this.closed = true;
    this.sseAbort?.abort();
    this.sseAbort = null;
  }
}

function extractPromptContent(prompt: ProviderPrompt): {
  text: string;
  images: Array<{ name: string; data: string }>;
} {
  if (prompt.input.type === "command") {
    const args = prompt.input.arguments?.trim();
    return {
      text: args ? `/${prompt.input.name} ${args}` : `/${prompt.input.name}`,
      images: [],
    };
  }

  const textParts: string[] = [];
  const images: Array<{ name: string; data: string }> = [];

  for (const part of prompt.input.content) {
    if (part.type === "text") {
      textParts.push(part.text);
    } else if (part.type === "image") {
      images.push({
        name: "image",
        data: part.data,
      });
    }
  }

  return {
    text: textParts.join("\n\n"),
    images,
  };
}
