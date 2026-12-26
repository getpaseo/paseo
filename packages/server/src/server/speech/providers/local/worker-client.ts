import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type pino from "pino";

import { parsePcm16MonoWav, parsePcmRateFromFormat } from "../../audio.js";
import type {
  SpeechStreamResult,
  SpeechToTextProvider,
  StreamingTranscriptionSession,
  TextToSpeechProvider,
} from "../../speech-provider.js";
import type { TurnDetectionProvider, TurnDetectionSession } from "../../turn-detection-provider.js";
import { applySherpaLoaderEnv } from "./sherpa/sherpa-runtime-env.js";
import type {
  LocalSpeechCreateSessionResult,
  LocalSpeechSessionKind,
  LocalSpeechTranscriptionResult,
  LocalSpeechTtsResult,
  LocalSpeechWorkerConfig,
  LocalSpeechWorkerRequest,
  LocalSpeechWorkerResponse,
  LocalSpeechWorkerToParentMessage,
} from "./worker-protocol.js";
import {
  bufferToWorkerBytes,
  type LocalSpeechWorkerBytes,
  workerBytesToBuffer,
} from "./worker-bytes.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SESSION_CREATE_TIMEOUT_MS = 60_000;
const AUDIO_TIMEOUT_MS_PER_SECOND = 2_000;
const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_LOCAL_SAMPLE_RATE = 16000;
const PCM16_BYTES_PER_SAMPLE = 2;
const WAV_HEADER_FALLBACK_BYTES = 44;
const STDERR_TAIL_MAX_CHARS = 8000;
const USER_ERROR_STDERR_MAX_CHARS = 1000;

type LocalSpeechWorkerRequestInput = LocalSpeechWorkerRequest extends infer Request
  ? Request extends LocalSpeechWorkerRequest
    ? Omit<Request, "requestId">
    : never
  : never;

type NonAppendWorkerRequestInput = Exclude<
  LocalSpeechWorkerRequestInput,
  { type: "session.append" }
>;

interface LocalSpeechWorkerProcess {
  connected: boolean;
  killed: boolean;
  pid?: number;
  stderr?: Readable | null;
  send(message: LocalSpeechWorkerRequest, callback: (error: Error | null) => void): boolean;
  disconnect(): void;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "message", listener: (message: LocalSpeechWorkerToParentMessage) => void): this;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

interface RequestWaiter {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

type QueuedRequest =
  | {
      kind: "session.append";
      sessionId: string;
      audioChunks: Buffer[];
      waiters: RequestWaiter[];
      enqueuedAt: number;
    }
  | {
      kind: "other";
      input: NonAppendWorkerRequestInput;
      sessionId: string | null;
      waiters: RequestWaiter[];
      enqueuedAt: number;
    };

interface ActiveRequest {
  requestId: string;
  worker: LocalSpeechWorkerProcess;
  type: LocalSpeechWorkerRequest["type"];
  summary: Record<string, unknown>;
  waiters: RequestWaiter[];
  timeout: ReturnType<typeof setTimeout>;
  timeoutMs: number;
  dispatchedAt: number;
}

interface LocalSpeechWorkerClientOptions {
  config: LocalSpeechWorkerConfig;
  logger: pino.Logger;
  requestTimeoutMs?: number;
  idleTtlMs?: number;
  forkWorker?: () => LocalSpeechWorkerProcess;
}

function resolveWorkerUrl(): URL {
  const currentUrl = import.meta.url;
  if (currentUrl.endsWith(".ts")) {
    return new URL("./worker-process.ts", currentUrl);
  }
  return new URL("./worker-process.js", currentUrl);
}

function resolveWorkerExecArgv(): string[] {
  if (!import.meta.url.endsWith(".ts")) {
    return [];
  }
  const loaderUrl = new URL("../../../../terminal/terminal-ts-loader.mjs", import.meta.url).href;
  const importSource = [
    'import { register } from "node:module";',
    'import { pathToFileURL } from "node:url";',
    `register(${JSON.stringify(loaderUrl)}, pathToFileURL("./"));`,
  ].join(" ");
  return [
    "--experimental-strip-types",
    "--import",
    `data:text/javascript,${encodeURIComponent(importSource)}`,
  ];
}

export function forkLocalSpeechWorker(forkChild: typeof fork = fork): LocalSpeechWorkerProcess {
  const env = { ...process.env };
  applySherpaLoaderEnv(env);
  return forkChild(fileURLToPath(resolveWorkerUrl()), [], {
    env,
    execArgv: resolveWorkerExecArgv(),
    serialization: "advanced",
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  }) as LocalSpeechWorkerProcess;
}

function isResponse(
  message: LocalSpeechWorkerToParentMessage,
): message is LocalSpeechWorkerResponse {
  return message.type === "response";
}

function truncateStart(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return value.slice(value.length - maxChars);
}

function concatBuffersToWorkerBytes(chunks: readonly Buffer[]): LocalSpeechWorkerBytes {
  let totalBytes = 0;
  for (const chunk of chunks) {
    totalBytes += chunk.byteLength;
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined.buffer;
}

function estimateTranscribeAudioSeconds(audio: LocalSpeechWorkerBytes, format: string): number {
  const buffer = workerBytesToBuffer(audio);
  if (format.toLowerCase().includes("audio/wav")) {
    try {
      const parsed = parsePcm16MonoWav(buffer);
      return parsed.pcm16.byteLength / (parsed.sampleRate * PCM16_BYTES_PER_SAMPLE);
    } catch {
      return (
        Math.max(0, buffer.byteLength - WAV_HEADER_FALLBACK_BYTES) /
        (DEFAULT_LOCAL_SAMPLE_RATE * PCM16_BYTES_PER_SAMPLE)
      );
    }
  }
  const sampleRate =
    parsePcmRateFromFormat(format, DEFAULT_LOCAL_SAMPLE_RATE) ?? DEFAULT_LOCAL_SAMPLE_RATE;
  return buffer.byteLength / (sampleRate * PCM16_BYTES_PER_SAMPLE);
}

function getRequestSessionId(input: NonAppendWorkerRequestInput): string | null {
  switch (input.type) {
    case "session.create":
    case "session.commit":
    case "session.clear":
    case "session.flush":
    case "session.reset":
    case "session.close":
      return input.sessionId;
    case "stt.transcribe":
    case "tts.synthesize":
      return null;
  }
}

function isPurgeableSessionRequest(entry: QueuedRequest, sessionId: string): boolean {
  if (entry.sessionId !== sessionId) {
    return false;
  }
  if (entry.kind === "session.append") {
    return true;
  }
  switch (entry.input.type) {
    case "session.commit":
    case "session.clear":
    case "session.flush":
    case "session.reset":
      return true;
    case "session.create":
    case "session.close":
    case "stt.transcribe":
    case "tts.synthesize":
      return false;
  }
}

function resolveWaiters(waiters: readonly RequestWaiter[], value: unknown): void {
  for (const waiter of waiters) {
    waiter.resolve(value);
  }
}

function rejectWaiters(waiters: readonly RequestWaiter[], error: Error): void {
  for (const waiter of waiters) {
    waiter.reject(error);
  }
}

function summarizeWorkerRequest(message: LocalSpeechWorkerRequest): Record<string, unknown> {
  switch (message.type) {
    case "session.create":
      return { kind: message.kind, sessionId: message.sessionId };
    case "session.append":
      return { sessionId: message.sessionId, audioBytes: message.audio.byteLength };
    case "session.commit":
    case "session.clear":
    case "session.flush":
    case "session.reset":
    case "session.close":
      return { sessionId: message.sessionId };
    case "stt.transcribe":
      return {
        model: message.model,
        audioBytes: message.audio.byteLength,
        format: message.format,
      };
    case "tts.synthesize":
      return { textLength: message.text.length };
  }
}

function formatExitStatus(code: number | null, signal: NodeJS.Signals | null): string {
  const parts: string[] = [];
  if (code !== null) {
    parts.push(`code ${code}`);
  }
  if (signal) {
    parts.push(`signal ${signal}`);
  }
  return parts.length > 0 ? parts.join(", ") : "unknown exit status";
}

function formatPendingRequestForMessage(request: Record<string, unknown>): string {
  const type = typeof request.type === "string" ? request.type : "unknown request";
  const kind = typeof request.kind === "string" ? ` (${request.kind})` : "";
  return `${type}${kind}`;
}

function buildWorkerExitMessage(params: {
  code: number | null;
  signal: NodeJS.Signals | null;
  pendingRequests: Array<Record<string, unknown>>;
  stderrTail: string;
}): string {
  const pending =
    params.pendingRequests.length > 0
      ? ` while handling ${params.pendingRequests
          .slice(0, 3)
          .map(formatPendingRequestForMessage)
          .join(", ")}`
      : "";
  const crashLogs =
    process.platform === "darwin" ? "daemon.log and macOS DiagnosticReports" : "daemon.log";
  const stderr = params.stderrTail
    ? ` Last stderr: ${truncateStart(params.stderrTail, USER_ERROR_STDERR_MAX_CHARS)}`
    : ` Check ${crashLogs} for Paseo Voice crash details.`;
  return `Local speech worker exited (${formatExitStatus(params.code, params.signal)})${pending}.${stderr}`;
}

export class LocalSpeechWorkerClient {
  private readonly config: LocalSpeechWorkerConfig;
  private readonly logger: pino.Logger;
  private readonly requestTimeoutMs: number;
  private readonly sessionCreateTimeoutMs: number;
  private readonly idleTtlMs: number;
  private readonly forkWorker: () => LocalSpeechWorkerProcess;
  private readonly requestQueue: QueuedRequest[] = [];
  private activeRequest: ActiveRequest | null = null;
  private readonly activeSessionIds = new Set<string>();
  private readonly sessionEmitters = new Map<string, EventEmitter>();
  private readonly bufferedBytesBySession = new Map<string, number>();
  private readonly sessionSampleRates = new Map<string, number>();
  private worker: LocalSpeechWorkerProcess | null = null;
  private workerPid: number | null = null;
  private stderrTail = "";
  private stderrLineBuffer = "";
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly intentionalWorkerCloses = new WeakSet<LocalSpeechWorkerProcess>();

  constructor(options: LocalSpeechWorkerClientOptions) {
    this.config = options.config;
    this.logger = options.logger.child({ component: "local-speech-worker-client" });
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.sessionCreateTimeoutMs = options.requestTimeoutMs ?? DEFAULT_SESSION_CREATE_TIMEOUT_MS;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.forkWorker = options.forkWorker ?? (() => forkLocalSpeechWorker());
  }

  async synthesizeSpeech(text: string): Promise<SpeechStreamResult> {
    const result = await this.enqueueRequest<LocalSpeechTtsResult>({
      type: "tts.synthesize",
      config: this.config,
      text,
    });
    return {
      stream: Readable.from([workerBytesToBuffer(result.audio)]),
      format: result.format,
    };
  }

  transcribeVoice(audio: Buffer, format: string): Promise<LocalSpeechTranscriptionResult> {
    return this.enqueueRequest<LocalSpeechTranscriptionResult>({
      type: "stt.transcribe",
      config: this.config,
      model: "voice",
      audio: bufferToWorkerBytes(audio),
      format,
    });
  }

  async createSession(
    kind: LocalSpeechSessionKind,
    emitter: EventEmitter,
  ): Promise<{ sessionId: string; requiredSampleRate: number }> {
    const sessionId = randomUUID();
    this.activeSessionIds.add(sessionId);
    this.sessionEmitters.set(sessionId, emitter);
    try {
      const result = await this.enqueueRequest<LocalSpeechCreateSessionResult>({
        type: "session.create",
        config: this.config,
        sessionId,
        kind,
      });
      if (this.activeSessionIds.has(sessionId)) {
        this.sessionSampleRates.set(sessionId, result.requiredSampleRate);
        this.bufferedBytesBySession.set(sessionId, 0);
      }
      return { sessionId, requiredSampleRate: result.requiredSampleRate };
    } catch (err) {
      this.activeSessionIds.delete(sessionId);
      this.sessionEmitters.delete(sessionId);
      this.bufferedBytesBySession.delete(sessionId);
      this.sessionSampleRates.delete(sessionId);
      this.scheduleIdleShutdownIfReady();
      throw err;
    }
  }

  appendSessionAudio(sessionId: string, audio: Buffer): void {
    void this.enqueueSessionAppend(sessionId, audio).catch((err) => {
      this.emitSessionError(sessionId, err);
    });
  }

  commitSession(sessionId: string): void {
    void this.enqueueRequest({ type: "session.commit", sessionId }).catch((err) => {
      this.emitSessionError(sessionId, err);
    });
  }

  clearSession(sessionId: string): void {
    void this.enqueueRequest({ type: "session.clear", sessionId }).catch((err) => {
      this.emitSessionError(sessionId, err);
    });
  }

  flushSession(sessionId: string): void {
    void this.enqueueRequest({ type: "session.flush", sessionId }).catch((err) => {
      this.emitSessionError(sessionId, err);
    });
  }

  resetSession(sessionId: string): void {
    void this.enqueueRequest({ type: "session.reset", sessionId }).catch((err) => {
      this.emitSessionError(sessionId, err);
    });
  }

  closeSession(sessionId: string): void {
    this.activeSessionIds.delete(sessionId);
    this.sessionEmitters.delete(sessionId);
    this.bufferedBytesBySession.delete(sessionId);
    this.sessionSampleRates.delete(sessionId);
    this.purgeQueuedSessionRequests(sessionId);

    if (this.worker && !this.worker.killed && this.worker.connected) {
      void this.enqueueRequest({ type: "session.close", sessionId }).catch(() => {
        // Closing is best-effort; the parent already dropped the session.
      });
    }
    this.scheduleIdleShutdownIfReady();
  }

  shutdown(): void {
    const worker = this.worker;
    const { active, queued } = this.detachWorkerAndResetState();
    this.terminateWorker(worker);
    this.rejectSettledRequests(active, queued, new Error("Local speech worker shut down"));
  }

  private enqueueSessionAppend(sessionId: string, audio: Buffer): Promise<void> {
    const snapshot = Buffer.from(audio);
    this.clearIdleTimer();

    return new Promise<void>((resolve, reject) => {
      const waiter: RequestWaiter = {
        resolve: () => resolve(),
        reject,
      };
      const tail = this.requestQueue.at(-1);
      if (tail && tail.kind === "session.append" && tail.sessionId === sessionId) {
        tail.audioChunks.push(snapshot);
        tail.waiters.push(waiter);
      } else {
        this.requestQueue.push({
          kind: "session.append",
          sessionId,
          audioChunks: [snapshot],
          waiters: [waiter],
          enqueuedAt: Date.now(),
        });
      }
      this.dispatchNext();
    });
  }

  private enqueueRequest<T = void>(input: NonAppendWorkerRequestInput): Promise<T> {
    this.clearIdleTimer();

    return new Promise<T>((resolve, reject) => {
      this.requestQueue.push({
        kind: "other",
        input,
        sessionId: getRequestSessionId(input),
        waiters: [
          {
            resolve: (value) => resolve(value as T),
            reject,
          },
        ],
        enqueuedAt: Date.now(),
      });
      this.dispatchNext();
    });
  }

  private purgeQueuedSessionRequests(sessionId: string): void {
    const purged: QueuedRequest[] = [];
    let writeIndex = 0;
    for (let readIndex = 0; readIndex < this.requestQueue.length; readIndex += 1) {
      const entry = this.requestQueue[readIndex];
      if (isPurgeableSessionRequest(entry, sessionId)) {
        purged.push(entry);
      } else {
        this.requestQueue[writeIndex] = entry;
        writeIndex += 1;
      }
    }
    this.requestQueue.length = writeIndex;

    if (purged.length === 0) {
      return;
    }
    const cancelError = new Error("Local speech session closed");
    for (const entry of purged) {
      rejectWaiters(entry.waiters, cancelError);
    }
  }

  private dispatchNext(): void {
    if (this.activeRequest !== null || this.requestQueue.length === 0) {
      return;
    }

    const entry = this.requestQueue.shift()!;
    const requestId = randomUUID();
    const message: LocalSpeechWorkerRequest =
      entry.kind === "session.append"
        ? {
            type: "session.append",
            requestId,
            sessionId: entry.sessionId,
            audio: concatBuffersToWorkerBytes(entry.audioChunks),
          }
        : ({ ...entry.input, requestId } as LocalSpeechWorkerRequest);

    const worker = this.ensureWorker();
    const timeoutMs = this.computeDispatchTimeoutMs(message);
    const requestSummary = summarizeWorkerRequest(message);
    this.clearIdleTimer();

    const active: ActiveRequest = {
      requestId,
      worker,
      type: message.type,
      summary: requestSummary,
      waiters: entry.waiters,
      timeoutMs,
      dispatchedAt: Date.now(),
      timeout: setTimeout(() => {
        this.handleActiveRequestTimeout(active);
      }, timeoutMs),
    };
    this.activeRequest = active;

    try {
      worker.send(message, (error) => {
        if (error) {
          this.failActiveSend(active, error);
        }
      });
    } catch (err) {
      this.failActiveSend(active, err instanceof Error ? err : new Error(String(err)));
    }
  }

  private failActiveSend(active: ActiveRequest, error: Error): void {
    if (this.activeRequest !== active) {
      return;
    }
    clearTimeout(active.timeout);
    this.activeRequest = null;
    rejectWaiters(active.waiters, error);
    this.continueOrScheduleIdle();
  }

  private continueOrScheduleIdle(): void {
    if (this.requestQueue.length > 0) {
      this.dispatchNext();
    } else {
      this.scheduleIdleShutdownIfReady();
    }
  }

  private computeDispatchTimeoutMs(message: LocalSpeechWorkerRequest): number {
    switch (message.type) {
      case "session.create":
        return this.sessionCreateTimeoutMs;
      case "session.append": {
        const previous = this.bufferedBytesBySession.get(message.sessionId) ?? 0;
        this.bufferedBytesBySession.set(message.sessionId, previous + message.audio.byteLength);
        return this.requestTimeoutMs;
      }
      case "session.commit": {
        const bufferedBytes = this.bufferedBytesBySession.get(message.sessionId) ?? 0;
        this.bufferedBytesBySession.set(message.sessionId, 0);
        const sampleRate =
          this.sessionSampleRates.get(message.sessionId) ?? DEFAULT_LOCAL_SAMPLE_RATE;
        const bufferedSeconds = bufferedBytes / (sampleRate * PCM16_BYTES_PER_SAMPLE);
        return this.requestTimeoutMs + Math.ceil(bufferedSeconds * AUDIO_TIMEOUT_MS_PER_SECOND);
      }
      case "session.clear":
        this.bufferedBytesBySession.set(message.sessionId, 0);
        return this.requestTimeoutMs;
      case "session.close":
        this.bufferedBytesBySession.delete(message.sessionId);
        this.sessionSampleRates.delete(message.sessionId);
        return this.requestTimeoutMs;
      case "stt.transcribe": {
        const estimatedAudioSeconds = estimateTranscribeAudioSeconds(message.audio, message.format);
        return (
          this.requestTimeoutMs + Math.ceil(estimatedAudioSeconds * AUDIO_TIMEOUT_MS_PER_SECOND)
        );
      }
      case "session.flush":
      case "session.reset":
      case "tts.synthesize":
        return this.requestTimeoutMs;
    }
  }

  private handleActiveRequestTimeout(active: ActiveRequest): void {
    if (this.activeRequest !== active) {
      return;
    }

    const timeoutError = new Error(`Local speech worker request timed out: ${active.type}`);
    const deadWorker = this.worker;
    const deadWorkerPid = this.workerPid;

    this.logger.error(
      {
        err: timeoutError,
        workerPid: deadWorkerPid,
        requestType: active.type,
        timeoutMs: active.timeoutMs,
        queuedCount: this.requestQueue.length,
        activeSessionCount: this.activeSessionIds.size,
        summary: active.summary,
        stderrTail: this.getStderrTail() || null,
      },
      "Local speech worker timed out; terminating worker",
    );

    const { queued, emitters } = this.detachWorkerAndResetState();
    this.terminateWorker(deadWorker, "SIGKILL");
    this.rejectSettledRequests(active, queued, timeoutError);
    for (const [sessionId, emitter] of emitters) {
      this.emitErrorIfObserved(sessionId, emitter, timeoutError, deadWorkerPid);
    }
  }

  private detachWorkerAndResetState(): {
    active: ActiveRequest | null;
    queued: QueuedRequest[];
    emitters: Array<[string, EventEmitter]>;
  } {
    this.clearIdleTimer();
    this.worker = null;
    this.workerPid = null;
    const active = this.activeRequest;
    if (active) {
      clearTimeout(active.timeout);
      this.activeRequest = null;
    }
    const queued = this.requestQueue.splice(0);
    const emitters: Array<[string, EventEmitter]> = [];
    for (const [sessionId, emitter] of this.sessionEmitters) {
      if (this.activeSessionIds.has(sessionId)) {
        emitters.push([sessionId, emitter]);
      }
    }
    this.activeSessionIds.clear();
    this.sessionEmitters.clear();
    this.bufferedBytesBySession.clear();
    this.sessionSampleRates.clear();
    return { active, queued, emitters };
  }

  private terminateWorker(worker: LocalSpeechWorkerProcess | null, signal?: NodeJS.Signals): void {
    if (!worker || worker.killed) {
      return;
    }
    this.intentionalWorkerCloses.add(worker);
    try {
      worker.disconnect();
    } catch {
      // ignore
    }
    try {
      worker.kill(signal);
    } catch {
      if (signal) {
        try {
          worker.kill();
        } catch {
          // ignore
        }
      }
    }
  }

  private rejectSettledRequests(
    active: ActiveRequest | null,
    queued: readonly QueuedRequest[],
    error: Error,
  ): void {
    if (active) {
      rejectWaiters(active.waiters, error);
    }
    for (const entry of queued) {
      rejectWaiters(entry.waiters, error);
    }
  }

  private ensureWorker(): LocalSpeechWorkerProcess {
    if (this.worker && !this.worker.killed && this.worker.connected) {
      return this.worker;
    }
    const worker = this.forkWorker();
    this.worker = worker;
    this.workerPid = worker.pid ?? null;
    this.stderrTail = "";
    this.stderrLineBuffer = "";
    this.logger.info(
      {
        workerPid: this.workerPid,
        modelsDir: this.config.modelsDir,
        voiceSttModel: this.config.voiceSttModel,
        dictationSttModel: this.config.dictationSttModel,
        voiceTtsModel: this.config.voiceTtsModel,
      },
      "Local speech worker spawned",
    );
    worker.stderr?.on("data", (chunk: Buffer | string) => {
      if (this.worker === worker) {
        this.handleWorkerStderr(chunk);
      }
    });
    worker.on("message", (message) => this.handleWorkerMessage(worker, message));
    worker.on("close", (code, signal) => this.handleWorkerExit(worker, code, signal));
    return worker;
  }

  private handleWorkerStderr(chunk: Buffer | string): void {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
    this.stderrTail = truncateStart(this.stderrTail + text, STDERR_TAIL_MAX_CHARS);

    this.stderrLineBuffer += text;
    const lines = this.stderrLineBuffer.split(/\r?\n/);
    this.stderrLineBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      this.logger.warn(
        { workerPid: this.workerPid, stderr: trimmed },
        "Local speech worker stderr",
      );
    }
  }

  private handleWorkerMessage(
    worker: LocalSpeechWorkerProcess,
    message: LocalSpeechWorkerToParentMessage,
  ): void {
    if (this.worker !== worker) {
      return;
    }
    if (isResponse(message)) {
      const active = this.activeRequest;
      if (!active || active.requestId !== message.requestId) {
        return;
      }
      clearTimeout(active.timeout);
      this.activeRequest = null;
      if (message.ok) {
        resolveWaiters(active.waiters, message.result);
      } else {
        rejectWaiters(active.waiters, new Error(message.error));
      }
      this.continueOrScheduleIdle();
      return;
    }

    const emitter = this.sessionEmitters.get(message.sessionId);
    if (!emitter) {
      return;
    }
    switch (message.type) {
      case "session.committed":
        emitter.emit("committed", message.payload);
        return;
      case "session.transcript":
        emitter.emit("transcript", message.payload);
        return;
      case "session.speech_started":
        emitter.emit("speech_started");
        return;
      case "session.speech_stopped":
        emitter.emit("speech_stopped");
        return;
      case "session.error":
        emitter.emit("error", new Error(message.error));
        return;
    }
  }

  private handleWorkerExit(
    worker: LocalSpeechWorkerProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const wasCurrentWorker = this.worker === worker;
    const wasIntentionalClose = this.intentionalWorkerCloses.has(worker);
    this.intentionalWorkerCloses.delete(worker);
    const workerPid = worker.pid ?? (wasCurrentWorker ? this.workerPid : null);
    const pendingRequests = wasCurrentWorker ? this.describePendingRequests() : [];
    const activeSessionCount = wasCurrentWorker ? this.activeSessionIds.size : 0;
    const stderrTail = wasCurrentWorker ? this.getStderrTail() : "";

    if (wasIntentionalClose) {
      this.logger.info(
        {
          workerPid,
          code,
          signal,
          pendingRequests,
          activeSessionCount,
          stderrTail: stderrTail || null,
        },
        "Local speech worker closed after shutdown",
      );
      if (wasCurrentWorker) {
        this.worker = null;
        this.workerPid = null;
      }
      return;
    }

    if (!wasCurrentWorker) {
      this.logger.warn(
        {
          workerPid,
          code,
          signal,
          pendingRequests,
          activeSessionCount,
          stderrTail: stderrTail || null,
        },
        "Stale local speech worker closed",
      );
      return;
    }

    const error = new Error(
      buildWorkerExitMessage({
        code,
        signal,
        pendingRequests,
        stderrTail,
      }),
    );

    this.logger.error(
      {
        err: error,
        workerPid,
        code,
        signal,
        pendingRequests,
        activeSessionCount,
        stderrTail: stderrTail || null,
      },
      "Local speech worker exited",
    );

    const { active, queued, emitters } = this.detachWorkerAndResetState();
    this.rejectSettledRequests(active, queued, error);
    for (const [sessionId, emitter] of emitters) {
      this.emitErrorIfObserved(sessionId, emitter, error, workerPid);
    }
  }

  private describePendingRequests(): Array<Record<string, unknown>> {
    const now = Date.now();
    const described: Array<Record<string, unknown>> = [];
    if (this.activeRequest) {
      described.push(
        Object.assign(
          {
            requestId: this.activeRequest.requestId,
            type: this.activeRequest.type,
            ageMs: Math.max(0, now - this.activeRequest.dispatchedAt),
          },
          this.activeRequest.summary,
        ),
      );
    }
    for (const entry of this.requestQueue.slice(0, 3)) {
      if (entry.kind === "session.append") {
        let audioBytes = 0;
        for (const chunk of entry.audioChunks) {
          audioBytes += chunk.byteLength;
        }
        described.push({
          type: "session.append",
          sessionId: entry.sessionId,
          audioBytes,
          queued: true,
          ageMs: Math.max(0, now - entry.enqueuedAt),
        });
      } else {
        described.push(
          Object.assign(
            {
              type: entry.input.type,
              queued: true,
              ageMs: Math.max(0, now - entry.enqueuedAt),
            },
            summarizeWorkerRequest({
              ...entry.input,
              requestId: "queued",
            } as LocalSpeechWorkerRequest),
          ),
        );
      }
    }
    return described;
  }

  private getStderrTail(): string {
    return truncateStart(this.stderrTail.trim(), STDERR_TAIL_MAX_CHARS);
  }

  private emitSessionError(sessionId: string, error: unknown): void {
    const emitter = this.sessionEmitters.get(sessionId);
    if (!emitter) {
      return;
    }
    this.emitErrorIfObserved(
      sessionId,
      emitter,
      error instanceof Error ? error : new Error(String(error)),
    );
  }

  private emitErrorIfObserved(
    sessionId: string,
    emitter: EventEmitter,
    error: Error,
    workerPid: number | null = this.workerPid,
  ): void {
    if (emitter.listenerCount("error") > 0) {
      emitter.emit("error", error);
      return;
    }
    this.logger.warn(
      { err: error, workerPid, sessionId },
      "Local speech worker session error had no listener",
    );
  }

  private scheduleIdleShutdownIfReady(): void {
    if (
      !this.worker ||
      this.activeRequest !== null ||
      this.requestQueue.length > 0 ||
      this.activeSessionIds.size > 0
    ) {
      return;
    }
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (
        this.activeRequest === null &&
        this.requestQueue.length === 0 &&
        this.activeSessionIds.size === 0
      ) {
        this.shutdown();
      }
    }, this.idleTtlMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

export class WorkerBackedTextToSpeechProvider implements TextToSpeechProvider {
  constructor(private readonly client: LocalSpeechWorkerClient) {}

  synthesizeSpeech(text: string): Promise<SpeechStreamResult> {
    return this.client.synthesizeSpeech(text);
  }
}

export class WorkerBackedSpeechToTextProvider implements SpeechToTextProvider {
  public readonly id = "local" as const;

  constructor(
    private readonly client: LocalSpeechWorkerClient,
    private readonly kind: Extract<LocalSpeechSessionKind, "voiceStt" | "dictationStt">,
  ) {}

  createSession(_params: {
    logger: pino.Logger;
    language?: string;
    prompt?: string;
  }): StreamingTranscriptionSession {
    return new WorkerBackedTranscriptionSession(this.client, this.kind);
  }
}

export class WorkerBackedTurnDetectionProvider implements TurnDetectionProvider {
  public readonly id = "local" as const;

  constructor(private readonly client: LocalSpeechWorkerClient) {}

  createSession(_params: { logger: pino.Logger }): TurnDetectionSession {
    return new WorkerBackedTurnDetectionSession(this.client);
  }
}

class WorkerBackedTranscriptionSession
  extends EventEmitter
  implements StreamingTranscriptionSession
{
  public requiredSampleRate = DEFAULT_LOCAL_SAMPLE_RATE;
  private connectedSessionId: string | null = null;
  private connecting: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly client: LocalSpeechWorkerClient,
    private readonly kind: Extract<LocalSpeechSessionKind, "voiceStt" | "dictationStt">,
  ) {
    super();
  }

  async connect(): Promise<void> {
    if (this.closed || this.connectedSessionId) {
      return;
    }
    if (!this.connecting) {
      this.connecting = this.connectRemoteSession();
    }
    await this.connecting;
  }

  private async connectRemoteSession(): Promise<void> {
    try {
      const result = await this.client.createSession(this.kind, this);
      if (this.closed) {
        this.client.closeSession(result.sessionId);
        return;
      }
      this.connectedSessionId = result.sessionId;
      this.requiredSampleRate = result.requiredSampleRate;
    } finally {
      this.connecting = null;
    }
  }

  appendPcm16(pcm16le: Buffer): void {
    const sessionId = this.connectedSessionId;
    if (!sessionId) {
      this.emit("error", new Error("Local STT session not connected"));
      return;
    }
    this.client.appendSessionAudio(sessionId, pcm16le);
  }

  commit(): void {
    const sessionId = this.connectedSessionId;
    if (!sessionId) {
      this.emit("error", new Error("Local STT session not connected"));
      return;
    }
    this.client.commitSession(sessionId);
  }

  clear(): void {
    const sessionId = this.connectedSessionId;
    if (sessionId) {
      this.client.clearSession(sessionId);
    }
  }

  close(): void {
    this.closed = true;
    const sessionId = this.connectedSessionId;
    this.connectedSessionId = null;
    if (sessionId) {
      this.client.closeSession(sessionId);
    }
  }
}

class WorkerBackedTurnDetectionSession extends EventEmitter implements TurnDetectionSession {
  public requiredSampleRate = DEFAULT_LOCAL_SAMPLE_RATE;
  private connectedSessionId: string | null = null;
  private connecting: Promise<void> | null = null;

  constructor(private readonly client: LocalSpeechWorkerClient) {
    super();
  }

  async connect(): Promise<void> {
    if (this.connectedSessionId) {
      return;
    }
    if (!this.connecting) {
      this.connecting = this.connectRemoteSession();
    }
    await this.connecting;
  }

  private async connectRemoteSession(): Promise<void> {
    try {
      const result = await this.client.createSession("vad", this);
      this.connectedSessionId = result.sessionId;
      this.requiredSampleRate = result.requiredSampleRate;
    } finally {
      this.connecting = null;
    }
  }

  appendPcm16(pcm16le: Buffer): void {
    const sessionId = this.connectedSessionId;
    if (!sessionId) {
      this.emit("error", new Error("Local turn-detection session not connected"));
      return;
    }
    this.client.appendSessionAudio(sessionId, pcm16le);
  }

  flush(): void {
    const sessionId = this.connectedSessionId;
    if (sessionId) {
      this.client.flushSession(sessionId);
    }
  }

  reset(): void {
    const sessionId = this.connectedSessionId;
    if (sessionId) {
      this.client.resetSession(sessionId);
    }
  }

  close(): void {
    const sessionId = this.connectedSessionId;
    this.connectedSessionId = null;
    if (sessionId) {
      this.client.closeSession(sessionId);
    }
  }
}
