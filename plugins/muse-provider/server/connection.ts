import { readLines } from "./read-lines.js";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { MuseError, classifyExit } from "./errors.js";
import { initializedSchema, fingerprint } from "./wire.js";

export interface WireFrame {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: { kind?: string; reason?: string; [key: string]: unknown };
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a decoded JSON-RPC frame without Zod allocation overhead on the streaming hot path.
 * Preserves `frameSchema` semantics: rejects non-objects, bad `jsonrpc`, invalid `id`/`method`,
 * and malformed `error` / `error.data` shapes while passing through unknown fields on `error.data`.
 */
function validateFrameError(error: unknown): void {
  if (!isPlainRecord(error)) {
    throw new Error("Invalid MSP frame error");
  }
  if (typeof error.code !== "number" || !Number.isFinite(error.code)) {
    throw new Error("Invalid MSP frame error code");
  }
  if (typeof error.message !== "string") {
    throw new Error("Invalid MSP frame error message");
  }
  const { data } = error;
  if (data === undefined) return;
  if (!isPlainRecord(data)) {
    throw new Error("Invalid MSP frame error data");
  }
  if (data.kind !== undefined && typeof data.kind !== "string") {
    throw new Error("Invalid MSP frame error data.kind");
  }
  if (data.reason !== undefined && typeof data.reason !== "string") {
    throw new Error("Invalid MSP frame error data.reason");
  }
}

export function parseFrame(raw: unknown): WireFrame {
  if (!isPlainRecord(raw)) {
    throw new Error("Expected MSP frame object");
  }
  if (raw.jsonrpc !== "2.0") {
    throw new Error('Expected jsonrpc "2.0"');
  }
  const { id, method, error } = raw;
  if (
    id !== undefined &&
    id !== null &&
    typeof id !== "string" &&
    (typeof id !== "number" || !Number.isFinite(id))
  ) {
    throw new Error("Invalid MSP frame id");
  }
  if (method !== undefined && typeof method !== "string") {
    throw new Error("Invalid MSP frame method");
  }
  if (error !== undefined) {
    validateFrameError(error);
  }
  return raw as unknown as WireFrame;
}

export function commandId(): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}
export interface Notification {
  method: string;
  params: unknown;
}

export class MspConnection {
  private readonly child;
  private readonly pending = new Map<string | number, PendingRequest>();
  private readonly listeners = new Set<(notification: Notification) => void>();
  private readonly exitListeners = new Set<(error: MuseError) => void>();
  private sequence = 0;
  private stderr = "";
  private failure: MuseError | null = null;
  private closing = false;
  private closeResult: Promise<void> | null = null;
  private readonly exited: Promise<void>;

  constructor(
    private readonly options: {
      launch: ProviderLaunch;
      /** Start `muse serve` as `[...wrap, command, ...args]`. */
      wrap?: readonly [string, ...string[]];
      cwd?: string;
      timeoutMs?: number;
      startupTimeoutMs?: number;
      serveArgs?: string[];
    },
  ) {
    const { launch, cwd } = options;
    this.child = spawnProcess(
      launch.command,
      [...launch.args, "serve", ...(options.serveArgs ?? [])],
      {
        wrap: options.wrap,
        env: launch.env,
        cwd,
        stdio: "pipe",
      },
    );
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-8192);
    });
    let closed = false;
    const lines = readLines(this.child.stdout, (line) => {
      if (closed) return;
      try {
        this.receive(parseFrame(JSON.parse(line)));
      } catch (error) {
        closed = true;
        const message = error instanceof Error ? error.message : String(error);
        this.fail(new MuseError("invalidFrame", `Invalid MSP frame: ${message}`));
        void this.close().catch(() => {});
      }
    });
    this.child.stdin.on("error", () => {
      /* Process exit owns the diagnostic and pending requests. */
    });
    this.child.on("error", (error) => this.fail(new MuseError("spawn", error.message)));
    this.exited = new Promise((resolve) => {
      this.child.once("close", (code, signal) => {
        lines.close();
        this.fail(classifyExit(code, signal, this.stderr));
        resolve();
      });
    });
  }

  async initialize(): Promise<void> {
    const response = await this.request(
      "initialize",
      {
        clientInfo: { name: "paseo", version: "1" },
        capabilities: {
          experimentalApi: true,
          requestedCapabilities: ["sessionMcp", "sessionListStream"],
        },
      },
      initializedSchema,
      this.options.startupTimeoutMs ?? 30000,
    );
    if (response.schema.fingerprint !== fingerprint) {
      process.stderr.write(
        `Muse MSP fingerprint mismatch: expected ${fingerprint}, received ${response.schema.fingerprint}\n`,
      );
    }
    this.write({ jsonrpc: "2.0", method: "initialized", params: {} });
  }

  onNotification(listener: (notification: Notification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onExit(listener: (error: MuseError) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }
  async command<T, P extends object>(method: string, params: P, schema: z.ZodType<T>): Promise<T> {
    const id =
      "commandId" in params && typeof params.commandId === "string"
        ? params.commandId
        : commandId();
    const input = { ...params, commandId: id };
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request(method, input, schema);
      } catch (error) {
        const retryable =
          error instanceof MuseError && ["overloaded", "backpressured"].includes(error.kind);
        if (!retryable || attempt === 2) throw error;
        await delay(100 * (attempt + 1));
      }
    }
  }
  async request<T>(
    method: string,
    params: object,
    schema: z.ZodType<T>,
    timeoutMs = this.options.timeoutMs ?? 10000,
  ): Promise<T> {
    if (this.failure) throw this.failure;
    if (this.closing) throw new MuseError("closed", "Muse host is closing");
    const id = ++this.sequence;
    const response = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new MuseError("timeout", `Muse ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
    return schema.parse(response);
  }
  close(): Promise<void> {
    if (this.closeResult) return this.closeResult;
    this.closing = true;
    // A failed close leaves the host possibly alive, so the next close must try again.
    const result = this.finishClose().catch((error: unknown) => {
      if (this.closeResult === result) this.closeResult = null;
      throw error;
    });
    this.closeResult = result;
    return result;
  }
  private async finishClose(): Promise<void> {
    this.child.stdin.end();
    const drained = await Promise.race([
      this.exited.then(() => true),
      delay(1000, undefined, { ref: false }).then(() => false),
    ]);
    if (drained) return;
    await terminateProcess(this.child);
    const stopped = await Promise.race([
      this.exited.then(() => true),
      delay(5000, undefined, { ref: false }).then(() => false),
    ]);
    if (!stopped) throw new MuseError("timeout", "Muse host did not close after termination");
  }
  private write(frame: object): void {
    this.child.stdin.write(JSON.stringify(frame) + "\n");
  }
  private receive(frame: WireFrame): void {
    if (frame.method) {
      if (frame.id !== undefined) {
        if (["approval/request", "userInput/request"].includes(frame.method)) {
          this.write({ jsonrpc: "2.0", id: frame.id, result: {} });
        } else {
          this.write({
            jsonrpc: "2.0",
            id: frame.id,
            error: { code: -32601, message: "Unsupported server request" },
          });
        }
        return;
      }
      for (const listener of this.listeners)
        listener({ method: frame.method, params: frame.params });
      return;
    }
    if (frame.id === undefined) throw new MuseError("invalidFrame", "MSP response has no id");
    if (frame.id === null) {
      if (!frame.error) throw new MuseError("invalidFrame", "MSP result has a null id");
      this.fail(new MuseError(frame.error.data?.kind ?? "rpc", frame.error.message));
      void this.close().catch(() => {});
      return;
    }
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(frame.id);
    if (frame.error) {
      let kind = frame.error.data?.kind ?? "rpc";
      if (frame.error.code === -32020) kind = "sessionNotFound";
      pending.reject(new MuseError(kind, frame.error.message, undefined, frame.error.data?.reason));
    } else pending.resolve(frame.result);
  }
  private fail(error: MuseError): void {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.closing) for (const listener of this.exitListeners) listener(error);
  }
}
