import type { ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  PROCESS_MARK_METHOD,
  type ProcessMark,
  type ProviderProcess,
  type ProviderProcessMessage,
  type ProviderProcessRequest,
  type ProviderPrompt,
} from "@getpaseo/plugin/server/provider";
import {
  JSONL_PROVIDER_LINE_BYTES,
  parseOversizedJsonRpcResponseId,
  ProviderLineReader,
} from "@getpaseo/protocol/provider-line-reader";
import type { Logger } from "pino";
import { z } from "zod";
import {
  OUTPUT_OFFSET_KEY,
  REPLAY_END_TYPE,
  type AgentProcessHost,
} from "./agent-process/agent-process-host.js";
import {
  jsonRpcProcessProtocol,
  REQUEST_IDS_PER_DAEMON,
} from "./agent-process/json-rpc-process.js";
import type { AgentStreamEvent } from "./agent-sdk-types.js";

const TERMINATE_GRACE_MS = 1_000;
const REPLAY_TIMEOUT_MS = 30_000;
const METHOD_NOT_FOUND = -32601;
const MAX_PENDING_LIVE_MARKS = 256;

const messageSchema = z.record(z.string(), z.unknown());

/** Written by an earlier daemon, from values the plugin and the agent had accepted. */
const NotesSchema = z.object({
  requestIdBase: z.number().int().nonnegative(),
  sessionId: z.string(),
  initialize: messageSchema,
  /** What `session/new` or `session/load` returned, with the changes since. */
  session: messageSchema,
  /** The last `available_commands_update` notification. */
  commands: messageSchema.nullable(),
  /** The prompts of the turn under way. */
  prompts: z.array(
    z.object({
      requestId: z.number().int(),
      /** Output up to this offset precedes the prompt. */
      sentAfter: z.number().int().nonnegative(),
      prompt: z.custom<ProviderPrompt>((value) => typeof value === "object" && value !== null),
    }),
  ),
});
type Notes = z.infer<typeof NotesSchema>;
type SentPrompt = Notes["prompts"][number];

interface PluginRequest {
  /** The id the plugin gave it. */
  id: unknown;
  method: string;
  params: Record<string, unknown>;
}

/** The session whose events tell how far the plugin has come. */
export interface HostedAgentSession {
  readonly currentTurnId: string | null;
  deliver(event: AgentStreamEvent): void;
  /** Gives the plugin a prompt the agent already has. False when the plugin refuses it. */
  repeatPrompt(prompt: ProviderPrompt): Promise<boolean>;
  /** The plugin is where the earlier daemon left it; later events are new. */
  replayEnded(): void;
}

interface Signal {
  promise: Promise<void>;
  resolve(): void;
}

function createSignal(): Signal {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Runs the ACP agent of one plugin session so that it survives this daemon. */
export class PluginAgentProcess {
  private agent: HostedAcpAgent | null = null;
  private session: HostedAgentSession | null = null;

  constructor(
    private readonly host: AgentProcessHost,
    private readonly logger: Logger,
  ) {}

  /** An agent an earlier daemon left running waits to be taken over. */
  get interrupted(): boolean {
    return this.host.interrupted !== null;
  }

  get hasHostedAgent(): boolean {
    return this.agent !== null;
  }

  open(request: ProviderProcessRequest): ProviderProcess {
    this.agent = new HostedAcpAgent({
      host: this.host,
      logger: this.logger,
      request,
      session: () => this.session,
    });
    return this.agent.asProviderProcess();
  }

  attach(session: HostedAgentSession): void {
    this.session = session;
  }

  /** Repeats what the agent did in the turn under way, then everything it did without a daemon. */
  async replay(): Promise<void> {
    await this.agent?.replay();
  }

  /** Call before the plugin gets the prompt. */
  sending(prompt: ProviderPrompt): void {
    this.agent?.expect(prompt);
  }

  /** The prompt did not reach the agent. */
  notSent(prompt: ProviderPrompt): void {
    this.agent?.forget(prompt);
  }

  /** Call once the event that ended the turn was emitted. */
  turnEnded(): void {
    this.agent?.saveSettledTurn();
  }

  /** Terminates the hosted agent process if one was started. */
  async close(): Promise<void> {
    await this.agent?.end();
  }
}

interface HostedAcpAgentOptions {
  host: AgentProcessHost;
  logger: Logger;
  request: ProviderProcessRequest;
  session: () => HostedAgentSession | null;
}

class HostedAcpAgent {
  /** Set while the plugin opens its session on an agent that already has one. */
  private opening: Notes | null;
  /** Prompts still to be repeated, while the output an earlier daemon handled is replayed. */
  private replaying: SentPrompt[] | null;
  /** Output up to this offset precedes the turn that is replayed. */
  private readonly replayFrom: number;
  private readonly requestIdBase: number;
  private nextRequestId: number;
  private readonly requests = new Map<number, PluginRequest>();
  private repeating: { requestId: number; sent: () => void } | null = null;
  private saved: Pick<Notes, "sessionId" | "initialize" | "session" | "commands">;
  private expected: ProviderPrompt[] = [];
  private prompts: SentPrompt[] = [];
  private promptedTurnId: string | null = null;
  /** The last offset passed to the plugin, and the last one whose events it has emitted. */
  private passedTo = 0;
  private handledTo: number | null = null;
  private passing = false;
  private nextMarkId = 0;
  private readonly marks = new Map<number, () => void>();
  private toPlugin: ReadableStreamDefaultController<ProviderProcessMessage> | null = null;
  private readonly child: Promise<ChildProcess>;
  private readonly exited: Promise<string>;
  /** Resolves once the plugin is done with the agent, and so no longer returns marks. */
  private readonly released = createSignal();
  private readonly replayRequested = createSignal();
  private readonly replayed = createSignal();
  private failure: string | null = null;

  constructor(private readonly options: HostedAcpAgentOptions) {
    const { interrupted } = options.host;
    const notes = interrupted ? NotesSchema.parse(interrupted.notes) : null;
    this.opening = notes;
    this.replaying = notes ? [...notes.prompts] : null;
    this.replayFrom = notes?.prompts[0]?.sentAfter ?? interrupted?.turnFrom ?? 0;
    this.prompts = notes?.prompts ?? [];
    this.promptedTurnId = interrupted?.turnId ?? null;
    this.requestIdBase = notes ? notes.requestIdBase + REQUEST_IDS_PER_DAEMON : 0;
    this.nextRequestId = this.requestIdBase;
    this.saved = notes ?? { sessionId: "", initialize: {}, session: {}, commands: null };
    if (!notes) this.replayRequested.resolve();
    this.child = this.start();
    this.exited = this.follow();
  }

  asProviderProcess(): ProviderProcess {
    const end = () => this.end();
    return {
      readable: new ReadableStream<ProviderProcessMessage>({
        start: (controller) => {
          this.toPlugin = controller;
        },
        cancel: () => {
          this.toPlugin = null;
          this.released.resolve();
        },
      }),
      writable: new WritableStream<ProviderProcessMessage>({
        write: (message) => this.receive(message),
        close: end,
        abort: end,
      }),
      exited: this.exited,
    };
  }

  async replay(): Promise<void> {
    this.opening = null;
    this.replayRequested.resolve();
    const timeout = new AbortController();
    try {
      await Promise.race([
        this.replayed.promise,
        this.exited.then((reason) => {
          throw new Error(reason);
        }),
        delay(REPLAY_TIMEOUT_MS, undefined, { signal: timeout.signal }).then(() => {
          throw new Error("Timed out repeating the output of the running agent");
        }),
      ]);
    } finally {
      timeout.abort();
    }
  }

  expect(prompt: ProviderPrompt): void {
    this.expected.push(prompt);
  }

  forget(prompt: ProviderPrompt): void {
    this.expected = this.expected.filter((candidate) => candidate !== prompt);
  }

  /** A turn can end while the agent is silent, and then no output reports it. */
  saveSettledTurn(): void {
    if (!this.passing && !this.replaying && this.handledTo !== null) this.save(this.handledTo);
  }

  private async start(): Promise<ChildProcess> {
    const { command, args, env, cwd, wrap } = this.options.request;
    const prepared = await this.options.host.prepare();
    const child = prepared.open({
      command,
      args,
      // The plugin settled the whole environment, so nothing is taken from this process.
      options: { env: {}, envOverlay: env, cwd, wrap: wrap ? [...wrap] : undefined },
      protocol: jsonRpcProcessProtocol,
    });
    this.options.host.note({ requestIdBase: this.requestIdBase });
    return child;
  }

  /** Resolves with what ended the agent, after the plugin got everything the agent printed. */
  private async follow(): Promise<string> {
    try {
      const child = await this.child;
      const ended = new Promise<string>((resolve) => {
        child.once("error", (error) => resolve(error.message));
        child.once("close", (code, signal) =>
          resolve(`ACP process exited (${signal ?? code ?? "unknown"})`),
        );
      });
      child.stdin!.on("error", () => undefined);
      child.stderr!.resume();
      await Promise.race([this.replayRequested.promise, this.released.promise]);
      const [reason] = await Promise.all([ended, this.read(child)]);
      return this.failure ?? reason;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      this.toPlugin?.close();
      this.toPlugin = null;
    }
  }

  private async read(child: ChildProcess): Promise<void> {
    const lines: string[] = [];
    const reader = new ProviderLineReader(
      JSONL_PROVIDER_LINE_BYTES,
      (line) => lines.push(line),
      (error) => {
        const id = parseOversizedJsonRpcResponseId(error.lineHead);
        if (id !== null) {
          lines.push(
            JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: error.message } }),
          );
          return;
        }
        this.failure = error.message;
        reader.close();
        this.stopAfterStreamFailure();
      },
    );
    try {
      for await (const chunk of child.stdout!) {
        reader.write(chunk as Buffer);
        await this.pass(lines.splice(0));
      }
      reader.flush();
      await this.pass(lines.splice(0));
    } catch (error) {
      this.options.logger.debug({ err: error }, "The output of a plugin's agent broke off");
    }
  }

  private async pass(lines: readonly string[]): Promise<void> {
    this.passing = true;
    let before = this.passedTo;
    for (const line of lines) {
      const message = this.parse(line);
      if (!message) continue;
      if (message.type === REPLAY_END_TYPE) {
        await this.endReplay();
        before = this.passedTo;
      } else {
        await this.passMessage(message);
      }
    }
    if (this.passedTo > before) {
      if (this.replaying) {
        await this.settle(false);
        this.handledTo = this.passedTo;
      } else {
        this.markLiveOffset(this.passedTo);
      }
    }
    this.passing = false;
  }

  private parse(line: string): ProviderProcessMessage | null {
    if (line.trim().length === 0) return null;
    try {
      const message = messageSchema.safeParse(JSON.parse(line));
      if (message.success) return message.data;
    } catch {
      // Reported below.
    }
    this.options.logger.debug("A plugin's agent printed a line that is not a JSON object");
    return null;
  }

  private async passMessage(tagged: ProviderProcessMessage): Promise<void> {
    const { [OUTPUT_OFFSET_KEY]: offset, ...message } = tagged;
    if (typeof offset === "number") {
      if (this.replaying) {
        await this.repeatPromptsBefore(offset);
        if (offset <= this.replayFrom) return;
      }
      this.passedTo = offset;
    }
    if (message.method !== undefined) {
      this.noteUpdate(message);
      this.toPlugin?.enqueue(message);
      return;
    }
    const request = typeof message.id === "number" ? this.requests.get(message.id) : undefined;
    // An answer to an earlier daemon.
    if (!request) return;
    this.requests.delete(message.id as number);
    this.noteResult(request, message.result);
    this.toPlugin?.enqueue({ ...message, id: request.id });
  }

  private async repeatPromptsBefore(offset: number): Promise<void> {
    while (this.replaying?.[0] && this.replaying[0].sentAfter < offset) {
      const sent = this.replaying.shift()!;
      // The plugin takes a prompt only in the state that the output before it led to.
      await this.settle(false);
      const passedOn = new Promise<void>((resolve) => {
        this.repeating = { requestId: sent.requestId, sent: resolve };
      });
      const accepted = this.options.session()?.repeatPrompt(sent.prompt) ?? Promise.resolve(false);
      await Promise.race([
        accepted.then((wasAccepted) => (wasAccepted ? passedOn : undefined)),
        this.released.promise,
      ]);
      this.repeating = null;
    }
  }

  private async endReplay(): Promise<void> {
    await this.repeatPromptsBefore(Number.POSITIVE_INFINITY);
    await this.settle(true);
    this.replaying = null;
    this.options.session()?.replayEnded();
    if (this.passedTo > 0) {
      this.handledTo = this.passedTo;
      this.save(this.passedTo);
    }
    this.replayed.resolve();
  }

  /**
   * Tracks live output offsets without blocking reads from the agent process: if the plugin pauses
   * mark handling while awaiting another RPC response (for example `applyInitialConfig` during an
   * ordered `session/load`), subsequent responses still flow instead of deadlocking.
   */
  private markLiveOffset(offset: number): void {
    if (!this.toPlugin) return;
    if (this.marks.size >= MAX_PENDING_LIVE_MARKS) {
      const oldest = this.marks.keys().next().value;
      if (oldest !== undefined) this.marks.delete(oldest);
    }
    const id = this.nextMarkId++;
    this.marks.set(id, () => {
      if (this.handledTo === null || offset > this.handledTo) {
        this.handledTo = offset;
      }
      if (!this.replaying) this.save(this.handledTo);
    });
    const params: ProcessMark = { id, replayEnded: false };
    this.toPlugin.enqueue({ jsonrpc: "2.0", method: PROCESS_MARK_METHOD, params });
  }

  /** Waits until the plugin has emitted the events of every message it was passed. */
  private async settle(replayEnded: boolean): Promise<void> {
    if (!this.toPlugin) return;
    const id = this.nextMarkId++;
    const returned = new Promise<void>((resolve) => {
      this.marks.set(id, resolve);
    });
    const params: ProcessMark = { id, replayEnded };
    this.toPlugin.enqueue({ jsonrpc: "2.0", method: PROCESS_MARK_METHOD, params });
    await Promise.race([returned, this.released.promise]);
    this.marks.delete(id);
  }

  private save(offset: number): void {
    const session = this.options.session();
    const turnId = session?.currentTurnId ?? null;
    const handled = this.options.host.handled(offset, { turnId, settled: turnId === null });
    session?.deliver(handled);
  }

  /** Takes a message the plugin wrote to its agent. */
  private async receive(message: ProviderProcessMessage): Promise<void> {
    const { id, method } = message;
    if (method === PROCESS_MARK_METHOD) {
      const markId = (message.params as ProcessMark).id;
      const resolve = this.marks.get(markId);
      if (resolve) {
        this.marks.delete(markId);
        resolve();
      }
      return;
    }
    if (typeof method !== "string" || id === undefined) {
      await this.write(message);
      return;
    }
    const params = messageSchema.safeParse(message.params).data ?? {};
    const request: PluginRequest = { id, method, params };
    if (this.opening) this.answer(this.opening, request);
    else if (method === "session/prompt" && this.repeating) {
      this.requests.set(this.repeating.requestId, request);
      this.repeating.sent();
    } else await this.forward(request);
  }

  private async forward(request: PluginRequest): Promise<void> {
    const id = this.nextRequestId++;
    this.requests.set(id, request);
    if (request.method === "session/prompt") this.notePrompt(id);
    await this.write({ jsonrpc: "2.0", id, method: request.method, params: request.params });
  }

  private async write(message: ProviderProcessMessage): Promise<void> {
    const child = await this.child;
    // Not awaited: an agent that stopped reading must still be possible to end.
    child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  /** The agent has its session already, so it is not asked again. */
  private answer(notes: Notes, { id, method, params }: PluginRequest): void {
    const reply = (outcome: Record<string, unknown>) =>
      this.toPlugin?.enqueue({ jsonrpc: "2.0", id, ...outcome });
    if (method === "initialize") reply({ result: notes.initialize });
    else if (method === "session/load" && params.sessionId === notes.sessionId) {
      reply({ result: notes.session });
      if (notes.commands) this.toPlugin?.enqueue(notes.commands);
    } else if (method === "session/set_mode") reply({ result: {} });
    else if (method === "session/set_config_option") {
      reply({ result: { configOptions: notes.session.configOptions ?? [] } });
    } else {
      const message = `The running agent cannot be asked for ${method} while it is taken over`;
      reply({ error: { code: METHOD_NOT_FOUND, message } });
    }
  }

  private notePrompt(requestId: number): void {
    const prompt = this.expected.shift();
    const turnId = this.options.session()?.currentTurnId ?? null;
    if (!prompt || !turnId) return;
    if (turnId !== this.promptedTurnId) {
      this.promptedTurnId = turnId;
      this.prompts = [];
      this.options.host.beginTurn(turnId);
    }
    this.prompts = [
      ...this.prompts,
      { requestId, sentAfter: this.passedTo, prompt: withoutImages(prompt) },
    ];
    this.options.host.note({ prompts: this.prompts });
  }

  private noteResult({ method, params }: PluginRequest, value: unknown): void {
    const result = messageSchema.safeParse(value).data;
    if (!result) return;
    if (method === "initialize") this.saved = { ...this.saved, initialize: result };
    else if (method === "session/new" || method === "session/load") {
      const sessionId = result.sessionId ?? params.sessionId;
      if (typeof sessionId === "string") this.saveSession({ sessionId, session: result });
    } else if (method === "session/set_mode") this.noteMode(params.modeId);
    else if (method === "session/set_config_option") this.noteOptions(result.configOptions);
  }

  private noteUpdate(message: ProviderProcessMessage): void {
    if (message.method !== "session/update") return;
    const { update } = message.params as { update?: Record<string, unknown> };
    if (update?.sessionUpdate === "current_mode_update") this.noteMode(update.currentModeId);
    else if (update?.sessionUpdate === "config_option_update") {
      this.noteOptions(update.configOptions);
    } else if (update?.sessionUpdate === "available_commands_update") {
      this.saveSession({ commands: message });
    }
  }

  private noteMode(currentModeId: unknown): void {
    const modes = messageSchema.safeParse(this.saved.session.modes).data;
    if (!modes || modes.currentModeId === currentModeId) return;
    this.saveSession({ session: { ...this.saved.session, modes: { ...modes, currentModeId } } });
  }

  private noteOptions(configOptions: unknown): void {
    if (Array.isArray(configOptions)) {
      this.saveSession({ session: { ...this.saved.session, configOptions } });
    }
  }

  private saveSession(change: Partial<Notes>): void {
    this.saved = { ...this.saved, ...change };
    this.options.host.note({ ...this.saved, prompts: this.prompts });
  }

  private stopAfterStreamFailure(): void {
    void this.end().catch(() => undefined);
  }

  async end(): Promise<void> {
    this.released.resolve();
    this.marks.clear();
    const child = await this.child.catch(() => null);
    if (!child) return;
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      child.kill(signal);
      const gone = await Promise.race([
        this.exited.then(() => true),
        delay(TERMINATE_GRACE_MS, false, { ref: false }),
      ]);
      if (gone) return;
    }
    throw new Error("The agent did not terminate after SIGKILL");
  }
}

/** A repeated prompt does not reach the agent, so its images need not be kept. */
function withoutImages(prompt: ProviderPrompt): ProviderPrompt {
  if (prompt.input.type !== "message") return prompt;
  const content = prompt.input.content.filter((part) => part.type !== "image");
  return {
    ...prompt,
    input: {
      type: "message",
      content: content.length > 0 ? content : [{ type: "text", text: "" }],
    },
  };
}
