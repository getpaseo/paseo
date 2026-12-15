import type {
  ProviderCatalog,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderMode,
  ProviderModel,
  ProviderPrompt,
  ProviderRegistration,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  encodeStudioModelId,
  readBreezeblueCredentials,
  runBreezeblueTtsAgent,
  runHttpAgent,
  runScriptAgent,
  StudioAgentsFileSchema,
  TurnAbortedError,
  type BreezeblueTtsDependencies,
  type StudioAgentDefinition,
  type StudioAgentSelection,
  type StudioJsonValue,
  type StudioTaskContext,
  type StudioTaskInput,
} from "./adapters.js";

const MODE_ID = "execute";
const DEFAULT_STUDIO_AGENT_ID = "script-runner";
const BREEZEBLUE_TTS_AGENT_ID = "breezeblue-tts";
const CAPABILITIES = ["prompt.message", "prompt.command"] as const;

const STUDIO_MODES: ProviderMode[] = [
  {
    id: MODE_ID,
    label: "Execute",
    description: "Run the selected studio agent against the task.",
    permissionTier: "safe",
  },
];

export const BUILTIN_STUDIO_AGENTS: readonly StudioAgentDefinition[] = [
  {
    id: DEFAULT_STUDIO_AGENT_ID,
    label: "Script runner",
    description:
      "Runs a local script or command with the task JSON on stdin and in the environment.",
    adapter: "script-runner",
  },
  {
    id: "http-agent",
    label: "HTTP agent",
    description: "Calls an HTTP JSON endpoint for TTS, image, or copywriting services.",
    adapter: "http-agent",
  },
  {
    id: BREEZEBLUE_TTS_AGENT_ID,
    label: "Breezeblue TTS",
    description:
      "Narrates the message with Breezeblue text-to-speech into the workspace, with word timestamps for captions.",
    adapter: "breezeblue-tts",
  },
];

interface StudioSession {
  config: ProviderSessionConfig;
  agents: StudioAgentSelection;
  modelId: string;
  controller: AbortController | null;
}

interface StudioOverrides {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  endpoint?: string;
  headers?: Record<string, string>;
}

export interface StudioProviderOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
}

export function createStudioProvider(
  options: StudioProviderOptions & { breezeblue?: BreezeblueTtsDependencies } = {},
): ProviderRegistration {
  return {
    id: "studio-provider",
    label: "Studio",
    description: "Local in-process agent adapters for studio scripts and HTTP services.",
    async connect({ versions }) {
      return createConnection(versions, options);
    },
  };
}

function createConnection(
  versions: readonly number[],
  options: StudioProviderOptions,
): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, StudioSession>();
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };

  async function catalog(): Promise<{
    models: ProviderModel[];
    selection: StudioAgentSelection;
  }> {
    const agents = await readStudioAgents(options);
    const selection = new Map<string, StudioAgentDefinition>();
    const models = agents.map((agent) => {
      const modelId = encodeStudioModelId(agent.id);
      selection.set(modelId, agent);
      return {
        id: modelId,
        label: agent.label,
        description: agent.description,
        isDefault: agent.id === DEFAULT_STUDIO_AGENT_ID,
      } satisfies ProviderModel;
    });
    return { models, selection };
  }

  async function handleOpen(
    input: Extract<ProviderInput, { type: "session.open" }>,
  ): Promise<void> {
    const { models, selection } = await catalog();
    const modelId = resolveModelId(input.config.model, models);
    sessions.set(input.sessionId, {
      config: input.config,
      agents: selection,
      modelId,
      controller: null,
    });
    emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: input.sessionId,
      capabilities: [...CAPABILITIES],
      restoration: "core",
      cwd: input.config.cwd,
      ...(input.config.title ? { title: input.config.title } : {}),
    });
    emitConfig(input.sessionId, modelId, input.config.mode, models, input.config.providerOptions);
    emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
  }

  function handlePrompt(sessionId: string, prompt: ProviderPrompt): void {
    const session = sessions.get(sessionId);
    if (!session) {
      emitPromptFailure(sessionId, prompt.clientMessageId, `Unknown studio session ${sessionId}`);
      return;
    }
    if (session.controller) {
      emitPromptFailure(
        sessionId,
        prompt.clientMessageId,
        "The studio session is already running a turn",
      );
      return;
    }
    const turnId = `${sessionId}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
    const controller = new AbortController();
    session.controller = controller;
    emit({
      type: "session.prompt_result",
      sessionId,
      clientMessageId: prompt.clientMessageId,
      result: { type: "turn", turnId },
    });
    emit({ type: "session.turn", sessionId, turnId, state: "started" });
    void runTurn(sessionId, session, prompt, turnId, controller.signal);
  }

  async function runTurn(
    sessionId: string,
    session: StudioSession,
    prompt: ProviderPrompt,
    turnId: string,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const definition = requireDefinition(session.agents, session.modelId);
      const providerOptions = session.config.providerOptions ?? {};
      const effectiveDefinition = mergeOverrides(definition, readStudioOverrides(providerOptions));
      const context: StudioTaskContext = {
        sessionId,
        turnId,
        taskId: prompt.clientMessageId,
        cwd: session.config.cwd,
        systemPrompt: session.config.systemPrompt,
        input: taskInputFromPrompt(prompt),
        options: providerOptions,
        env: session.config.env,
        signal,
        emitStatus: (status) => emitStatus(sessionId, turnId, status),
      };
      const result = await runAdapter(effectiveDefinition, context, options);
      if (signal.aborted) throw new TurnAbortedError();
      emitAssistant(sessionId, turnId, result.summary);
      session.controller = null;
      emitTurnTerminal(sessionId, turnId, { state: "completed" });
    } catch (error) {
      session.controller = null;
      if (signal.aborted || error instanceof TurnAbortedError) {
        emitTurnTerminal(sessionId, turnId, { state: "canceled" });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      emitTimeline(sessionId, turnId, "error", (id) => ({ id, type: "error", message }));
      emitTurnTerminal(sessionId, turnId, { state: "failed", error: { message } });
    }
  }

  function emitTurnTerminal(
    sessionId: string,
    turnId: string,
    terminal:
      | { state: "completed" | "failed"; error?: { message: string } }
      | { state: "canceled" },
  ): void {
    emit({ type: "session.turn", sessionId, turnId, ...terminal });
  }

  async function configure(
    input: Extract<ProviderInput, { type: "session.configure" }>,
  ): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) {
      emitRequestFailure(input.requestId, `Unknown studio session ${input.sessionId}`);
      return;
    }
    const models: ProviderModel[] = [...session.agents.entries()].map(([modelId, agent]) => ({
      id: modelId,
      label: agent.label,
      description: agent.description,
    }));
    const modelId = resolveModelId(input.changes.model ?? session.modelId, models);
    session.modelId = modelId;
    session.config = {
      ...session.config,
      model: modelId,
      providerOptions: input.changes.providerOptions ?? session.config.providerOptions,
    };
    emitConfig(
      input.sessionId,
      modelId,
      input.changes.mode ?? session.config.mode,
      models,
      session.config.providerOptions,
    );
    emit({ type: "request.completed", requestId: input.requestId });
  }

  function emitConfig(
    sessionId: string,
    modelId: string,
    mode: string | undefined,
    models: ProviderModel[],
    providerOptions: Readonly<Record<string, unknown>> | undefined,
  ): void {
    const serializableOptions = providerOptions
      ? (JSON.parse(JSON.stringify(providerOptions)) as Readonly<Record<string, StudioJsonValue>>)
      : undefined;
    emit({
      type: "session.config",
      sessionId,
      config: {
        model: modelId,
        mode: mode ?? MODE_ID,
        models,
        modes: STUDIO_MODES,
        thinkingOptions: [],
        ...(serializableOptions ? { providerOptions: serializableOptions } : {}),
      },
    });
  }

  async function send(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog": {
        const { models } = await catalog();
        const catalogValue: ProviderCatalog = {
          models,
          modes: STUDIO_MODES,
          defaultMode: MODE_ID,
          ...(models[0] ? { defaultModel: models[0].id } : {}),
        };
        emit({ type: "catalog", requestId: input.requestId, catalog: catalogValue });
        return;
      }
      case "session.open":
        await handleOpen(input);
        return;
      case "session.prompt":
        handlePrompt(input.sessionId, input.prompt);
        return;
      case "session.interrupt":
        sessions.get(input.sessionId)?.controller?.abort();
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.close": {
        sessions.get(input.sessionId)?.controller?.abort();
        sessions.delete(input.sessionId);
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.configure":
        await configure(input);
        return;
      case "session.can_stop_runtime":
        emit({
          type: "session.can_stop_runtime",
          requestId: input.requestId,
          sessionId: input.sessionId,
          canStop: !sessions.get(input.sessionId)?.controller,
        });
        return;
      case "request.cancel":
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.permission":
        emit({
          type: "session.permission_resolved",
          sessionId: input.sessionId,
          permissionId: input.permissionId,
        });
        return;
      case "sessions":
        emit({ type: "sessions", requestId: input.requestId, sessions: [] });
        return;
      default:
        emitRequestFailure(input.requestId, `Studio provider does not support ${input.type}`);
    }
  }

  function emitStatus(sessionId: string, turnId: string, message: string): void {
    emitTimeline(sessionId, turnId, "status", (id) => ({
      id,
      type: "notification",
      level: "info",
      message,
    }));
  }

  function emitAssistant(sessionId: string, turnId: string, text: string): void {
    emitTimeline(sessionId, turnId, "assistant", (id) => ({
      id,
      type: "assistant_message",
      text,
    }));
  }

  function emitTimeline(
    sessionId: string,
    turnId: string,
    kind: string,
    item: (id: string) => Extract<ProviderEvent, { type: "timeline.item" }>["item"],
  ): void {
    emit({
      type: "timeline.item",
      sessionId,
      item: item(`${turnId}:${kind}:${Date.now()}`),
    });
  }

  function emitPromptFailure(sessionId: string, clientMessageId: string, message: string): void {
    emit({
      type: "session.prompt_result",
      sessionId,
      clientMessageId,
      result: { type: "failed", error: { message } },
    });
  }

  function emitRequestFailure(requestId: string, message: string): void {
    emit({ type: "request.failed", requestId, error: { message } });
  }

  return {
    version: versions[0] ?? 1,
    capabilities: [...CAPABILITIES],
    send,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      for (const session of sessions.values()) session.controller?.abort();
      sessions.clear();
      listeners.clear();
    },
  };
}

async function runAdapter(
  definition: StudioAgentDefinition,
  context: StudioTaskContext,
  options: StudioProviderOptions & { breezeblue?: BreezeblueTtsDependencies },
): Promise<{ summary: string; artifacts: string[] }> {
  switch (definition.adapter) {
    case "http-agent":
      return runHttpAgent(definition, context);
    case "breezeblue-tts": {
      const credentials = await readBreezeblueCredentials(resolveHome(options), {
        ...(options.env ?? process.env),
        ...context.env,
      });
      return runBreezeblueTtsAgent(definition, context, credentials, options.breezeblue);
    }
    case "script-runner":
      return runScriptAgent(definition, context);
  }
}

function taskInputFromPrompt(prompt: ProviderPrompt): StudioTaskInput {
  if (prompt.input.type === "command") {
    return { type: "command", name: prompt.input.name, arguments: prompt.input.arguments };
  }
  const text = prompt.input.content
    .map((part) => (part.type === "text" ? part.text : `[${part.type}]`))
    .join("\n");
  return { type: "message", text };
}

function requireDefinition(agents: StudioAgentSelection, modelId: string): StudioAgentDefinition {
  const agent = agents.get(modelId);
  if (!agent) throw new Error(`Unknown studio agent for model ${modelId}`);
  return agent;
}

export function resolveModelId(
  requestedModel: string | undefined,
  models: readonly ProviderModel[],
): string {
  if (requestedModel && models.some((model) => model.id === requestedModel)) {
    return requestedModel;
  }
  return (
    models.find((model) => model.isDefault)?.id ??
    models[0]?.id ??
    encodeStudioModelId(DEFAULT_STUDIO_AGENT_ID)
  );
}

/** Applies per-turn overrides (command, endpoint, timeout) from provider options. */
export function readStudioOverrides(options: Readonly<Record<string, unknown>>): StudioOverrides {
  const overrides: StudioOverrides = {};
  const command = options.command;
  if (typeof command === "string" && command.trim()) overrides.command = command;
  const args = options.args;
  if (Array.isArray(args) && args.every((item) => typeof item === "string")) {
    overrides.args = args.map(String);
  }
  const timeoutMs = options.timeoutMs;
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    overrides.timeoutMs = timeoutMs;
  }
  const endpoint = options.endpoint;
  if (typeof endpoint === "string" && endpoint.trim()) overrides.endpoint = endpoint;
  const headers = options.headers;
  if (headers && typeof headers === "object" && !Array.isArray(headers)) {
    const entries = Object.entries(headers).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    );
    if (entries.length > 0) overrides.headers = Object.fromEntries(entries);
  }
  return overrides;
}

export async function readStudioAgents(
  options: StudioProviderOptions = {},
): Promise<StudioAgentDefinition[]> {
  const path = join(resolveHome(options), "studio-agents.json");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return [...BUILTIN_STUDIO_AGENTS];
    throw error;
  }
  const parsed = StudioAgentsFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`Invalid studio-agents.json: ${parsed.error.message}`);
  }
  const merged = new Map(BUILTIN_STUDIO_AGENTS.map((agent) => [agent.id, agent]));
  for (const agent of parsed.data.agents) merged.set(agent.id, agent);
  return [...merged.values()];
}

function resolveHome(options: StudioProviderOptions): string {
  const configured = (options.env ?? process.env).PASEO_HOME?.trim();
  if (configured) return configured;
  return options.home ?? join(homedir(), ".paseo");
}

function mergeOverrides(
  definition: StudioAgentDefinition,
  overrides: StudioOverrides,
): StudioAgentDefinition {
  return {
    ...definition,
    ...overrides,
    env: { ...definition.env, ...overrides.env },
    headers: { ...definition.headers, ...overrides.headers },
  };
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT";
}
