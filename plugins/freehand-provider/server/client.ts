import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import type { ChildProcess } from "node:child_process";
import type { z } from "zod";
import {
  okResponseSchema,
  sseEventSchema,
  startInfoSchema,
  type FreehandSseEvent,
} from "./wire.js";

export class FreehandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus?: number,
    readonly apiCode?: string,
  ) {
    super(message);
    this.name = "FreehandError";
  }
}

export interface FreehandEndpoint {
  baseUrl: string;
  token: string;
  version?: string;
}

export interface FreehandClientOptions {
  launch: ProviderLaunch;
  cwd?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class FreehandServerClient {
  private child: ChildProcess | null = null;
  private endpoint: FreehandEndpoint | null = null;
  private startPromise: Promise<FreehandEndpoint> | null = null;
  private closed = false;
  private stderrTail = "";

  constructor(private readonly options: FreehandClientOptions) {}

  async start(): Promise<FreehandEndpoint> {
    if (this.closed) throw new FreehandError("closed", "Freehand server client is closed");
    if (this.endpoint) return this.endpoint;
    this.startPromise ??= this.spawnAndWait();
    return this.startPromise;
  }

  private async spawnAndWait(): Promise<FreehandEndpoint> {
    const { launch, cwd } = this.options;
    const child = spawnProcess(launch.command, [...launch.args, "web", "--json", "--port", "0"], {
      env: launch.env,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    this.stderrTail = "";

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4096);
    });

    const timeoutMs = this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;

    return await new Promise<FreehandEndpoint>((resolve, reject) => {
      let settled = false;
      let buffer = "";

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        child.off("exit", onExit);
        child.off("error", onError);
        fn();
      };

      const fail = (error: Error) => {
        finish(() => {
          this.startPromise = null;
          this.endpoint = null;
          void this.killChild(child);
          reject(error);
        });
      };

      const timer = setTimeout(() => {
        fail(
          new FreehandError(
            "startup_timeout",
            `Freehand server did not start within ${timeoutMs}ms${this.formatStderr()}`,
          ),
        );
      }, timeoutMs);

      const onError = (err: Error) => {
        fail(new FreehandError("spawn_failed", `Failed to start Freehand: ${err.message}`));
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        fail(
          new FreehandError(
            "exited",
            `Freehand server exited before ready (code=${code ?? "null"}, signal=${signal ?? "null"})${this.formatStderr()}`,
          ),
        );
      };

      const onData = (chunk: string) => {
        buffer += chunk;
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) return;
        const line = buffer.slice(0, newlineIndex).trim();
        try {
          const parsed = startInfoSchema.parse(JSON.parse(line));
          const url = new URL(parsed.url);
          const token = url.searchParams.get("token");
          if (!token) {
            throw new Error("Missing token parameter in Freehand server URL");
          }
          const endpoint: FreehandEndpoint = {
            baseUrl: `${url.protocol}//${url.host}`,
            token,
            version: parsed.version,
          };
          this.endpoint = endpoint;
          finish(() => resolve(endpoint));
        } catch (err) {
          fail(
            new FreehandError(
              "invalid_startup",
              `Invalid Freehand startup payload: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", onData);
      child.once("exit", onExit);
      child.once("error", onError);
    });
  }

  private formatStderr(): string {
    const trimmed = this.stderrTail.trim();
    return trimmed ? `: ${trimmed}` : "";
  }

  async get<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    const endpoint = await this.start();
    return this.request("GET", endpoint, path, undefined, schema, signal);
  }

  async post<T>(
    path: string,
    body: Record<string, unknown>,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const endpoint = await this.start();
    return this.request("POST", endpoint, path, body, schema, signal);
  }

  private async request<T>(
    method: "GET" | "POST",
    endpoint: FreehandEndpoint,
    path: string,
    body: Record<string, unknown> | undefined,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      signal: combinedSignal,
    };
    if (method === "POST" && body !== undefined) {
      init.body = JSON.stringify(body);
    }

    const response = await fetch(`${endpoint.baseUrl}${path}`, init);

    const text = await response.text();
    let json: unknown = {};
    if (text.trim()) {
      try {
        json = JSON.parse(text);
      } catch {
        if (!response.ok) {
          throw new FreehandError(
            "http_error",
            `Freehand HTTP ${response.status}: ${text}`,
            response.status,
          );
        }
        throw new FreehandError("invalid_json", `Invalid JSON from Freehand ${path}`);
      }
    }

    if (!response.ok) {
      const record = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
      let message = `Freehand HTTP ${response.status} on ${path}`;
      if (typeof record.error === "string") {
        message = record.error;
      } else if (typeof record.message === "string") {
        message = record.message;
      }
      const apiCode = typeof record.code === "string" ? record.code : undefined;
      throw new FreehandError("http_error", message, response.status, apiCode);
    }

    return schema.parse(json);
  }

  async streamEvents(
    sessionId: string,
    options: {
      after?: number;
      signal: AbortSignal;
      onEvent: (event: FreehandSseEvent) => void;
    },
  ): Promise<void> {
    const endpoint = await this.start();
    const query = options.after !== undefined ? `?after=${options.after}` : "";
    const response = await fetch(
      `${endpoint.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/events${query}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          Accept: "text/event-stream",
        },
        signal: options.signal,
      },
    );

    if (!response.ok || !response.body) {
      throw new FreehandError(
        "sse_error",
        `Failed to open Freehand event stream (${response.status})`,
        response.status,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];

    const flushFrame = () => {
      if (dataLines.length === 0) return;
      const payload = dataLines.join("\n").trim();
      dataLines = [];
      if (!payload) return;
      try {
        const parsed = sseEventSchema.safeParse(JSON.parse(payload));
        if (parsed.success) {
          options.onEvent(parsed.data);
        }
      } catch {
        // Ignore malformed SSE comment/heartbeat frames.
      }
    };

    try {
      while (!options.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
          buffer = buffer.slice(newlineIndex + 1);
          if (line === "") {
            flushFrame();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
          newlineIndex = buffer.indexOf("\n");
        }
      }
      flushFrame();
    } finally {
      reader.releaseLock();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const endpoint = this.endpoint;
    const child = this.child;
    this.endpoint = null;
    this.child = null;
    this.startPromise = null;

    if (endpoint) {
      try {
        await this.request(
          "POST",
          endpoint,
          "/api/shutdown",
          {},
          okResponseSchema,
          AbortSignal.timeout(1500),
        );
      } catch {
        // Best effort graceful shutdown; fall through to terminateProcess.
      }
    }
    if (child) {
      await this.killChild(child);
    }
  }

  private async killChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      await terminateProcess(child);
    } catch {
      // Ignore already-exited child.
    }
  }
}
