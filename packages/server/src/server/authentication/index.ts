import { randomUUID } from "node:crypto";
import {
  AuthProblemSchema,
  AuthSourceSchema,
  AuthStatusSchema,
  AuthStepSchema,
  type AuthAttempt,
  type AuthSource,
  type AuthStatus,
} from "@getpaseo/protocol/messages";
import { z } from "zod";
import type { Logger } from "pino";

export interface AuthenticationSourcePort {
  call(
    operation: "status" | "authenticate" | "acquire" | "disconnect" | "revoke",
    input: unknown,
    signal: AbortSignal,
  ): Promise<unknown>;
  cancel(attemptId: string): void;
}
type Metadata = Omit<AuthSource, "status">;
interface Source {
  metadata: Metadata;
  port: AuthenticationSourcePort;
  pluginId: string;
  lifetime: AbortController;
  status: AuthStatus;
  expiry?: ReturnType<typeof setTimeout>;
  checking?: Promise<void>;
  revision: number;
  mutating: boolean;
  saving?: Attempt;
}
interface Attempt {
  snapshot: AuthAttempt;
  owner: string;
  pluginId: string;
  source: Source;
  timer: ReturnType<typeof setTimeout>;
  retention?: ReturnType<typeof setTimeout>;
  promptTimer?: ReturnType<typeof setTimeout>;
  input?: { resolve(value: string): void; reject(error: Error): void };
  committed: boolean;
}
const problemSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("available"),
    value: z.json(),
    expiresAt: z.iso.datetime().optional(),
  }),
  ...AuthProblemSchema.options,
]);
function active(attempt: Attempt): boolean {
  return ["starting", "waiting", "finishing"].includes(attempt.snapshot.state);
}

/** Owns attempts and safe observations. Source workers own credentials and vendor decisions. */
export class AuthenticationService {
  private readonly sources = new Map<string, Source>();
  private readonly retiringSources = new Map<string, Source>();
  private readonly attempts = new Map<string, Attempt>();
  private readonly listeners = new Set<(sourceId: string) => void>();
  private readonly attemptListeners = new Map<string, Set<(attempt: AuthAttempt) => void>>();
  constructor(
    private readonly options: {
      logger?: Pick<Logger, "info">;
      attemptMs?: number;
      finalizationMs?: number;
      retentionMs?: number;
      now?: () => number;
    } = {},
  ) {}
  private now(): number {
    return (this.options.now ?? Date.now)();
  }
  register({
    metadata,
    port,
    pluginId,
  }: {
    metadata: Metadata;
    port: AuthenticationSourcePort;
    pluginId: string;
  }): void {
    const parsed = AuthSourceSchema.omit({ status: true }).parse(metadata);
    const retiring = this.retiringSources.get(parsed.id);
    if (retiring?.saving || retiring?.mutating) throw new Error("Authentication is finishing");
    if (this.sources.has(parsed.id))
      throw new Error(`Duplicate authentication source: ${parsed.id}`);
    if (new Set(parsed.methods.map((method) => method.id)).size !== parsed.methods.length)
      throw new Error("Duplicate authentication method");
    const source: Source = {
      metadata: parsed,
      port,
      pluginId,
      lifetime: new AbortController(),
      status: { status: "unavailable", message: "Checking authentication" },
      revision: 0,
      mutating: false,
    };
    this.sources.set(parsed.id, source);
    this.refreshStatus(parsed.id);
  }
  unregisterPlugin(pluginId: string): void {
    for (const [id, source] of this.sources) {
      if (source.pluginId !== pluginId) continue;
      this.sources.delete(id);
      if (source.saving || source.mutating) this.retiringSources.set(id, source);
      source.lifetime.abort();
      clearTimeout(source.expiry);
      for (const attempt of this.attempts.values())
        if (attempt.source === source && active(attempt))
          this.finish({
            attempt,
            state: "failed",
            error: "Authentication source stopped; check its status before retrying",
          });
      this.notify(id);
    }
  }
  list(): AuthSource[] {
    return [...this.sources.values()].map((source) =>
      structuredClone({ ...source.metadata, status: source.status }),
    );
  }
  subscribe(listener: (sourceId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private notify(id: string): void {
    for (const listener of this.listeners) listener(id);
  }
  changed(id: string): void {
    const source = this.sources.get(id);
    if (!source) return;
    this.notify(id);
    this.refreshStatus(id);
  }
  private refreshStatus(id: string): void {
    const source = this.sources.get(id);
    if (!source) return;
    source.revision++;
    if (source.checking) return;
    source.checking = this.check(source).then((checkedRevision) => {
      source.checking = undefined;
      if (this.sources.get(id) === source && checkedRevision !== source.revision)
        this.refreshStatus(id);
      return undefined;
    });
  }
  private async check(source: Source): Promise<number> {
    let revision: number;
    do {
      revision = source.revision;
      let status: AuthStatus;
      try {
        status = AuthStatusSchema.parse(
          await source.port.call("status", {}, source.lifetime.signal),
        );
      } catch {
        status = { status: "error", message: "Unable to check authentication" };
      }
      if (this.sources.get(source.metadata.id) !== source) return revision;
      if (revision !== source.revision) continue;
      clearTimeout(source.expiry);
      if (status.status === "connected" && status.expiresAt) {
        const remaining = Date.parse(status.expiresAt) - this.now();
        if (remaining <= 0) status = { status: "sign_in_required", reason: "expired" };
        else
          source.expiry = setTimeout(
            () => {
              if (Date.parse(status.status === "connected" ? status.expiresAt! : "") <= this.now())
                source.status = { status: "sign_in_required", reason: "expired" };
              this.changed(source.metadata.id);
            },
            Math.min(remaining, 2_147_483_647),
          );
      }
      const differs = JSON.stringify(source.status) !== JSON.stringify(status);
      source.status = status;
      if (differs) this.notify(source.metadata.id);
    } while (revision !== source.revision);
    return revision;
  }
  async acquire({
    pluginId,
    request,
    signal,
  }: {
    pluginId: string;
    request: { sourceId: string; credentialType: string; forceRefresh: boolean };
    signal: AbortSignal;
  }): Promise<z.infer<typeof problemSchema>> {
    const source = this.sources.get(request.sourceId);
    let outcome = "unavailable";
    try {
      if (!source)
        return { status: "unavailable", message: "Authentication source is unavailable" };
      if (source.metadata.credentialType !== request.credentialType) {
        outcome = "format_mismatch";
        throw new Error("Credential type mismatch");
      }
      const lifetime = AbortSignal.any([signal, source.lifetime.signal]);
      lifetime.throwIfAborted();
      let result: z.infer<typeof problemSchema>;
      try {
        result = problemSchema.parse(
          await source.port.call("acquire", { forceRefresh: request.forceRefresh }, lifetime),
        );
      } catch {
        if (this.sources.get(request.sourceId) !== source)
          return { status: "unavailable", message: "Authentication source is unavailable" };
        lifetime.throwIfAborted();
        result = { status: "error", message: "Unable to acquire authentication" };
      }
      if (this.sources.get(request.sourceId) !== source)
        return { status: "unavailable", message: "Authentication source is unavailable" };
      lifetime.throwIfAborted();
      if (
        result.status === "available" &&
        result.expiresAt &&
        Date.parse(result.expiresAt) <= this.now()
      )
        result = { status: "sign_in_required", reason: "expired" };
      outcome = result.status;
      this.refreshStatus(request.sourceId);
      return result;
    } finally {
      this.options.logger?.info(
        {
          pluginId,
          sourceId: request.sourceId,
          timestamp: new Date(this.now()).toISOString(),
          outcome,
        },
        "Plugin authentication acquisition",
      );
    }
  }
  start({
    owner,
    sourceId,
    methodId,
  }: {
    owner: string;
    sourceId: string;
    methodId: string;
  }): AuthAttempt {
    const source = this.sources.get(sourceId);
    if (!source) throw new Error("Authentication source is unavailable");
    if (source.mutating) throw new Error("Authentication source is busy");
    for (const attempt of this.attempts.values())
      if (attempt.source === source && active(attempt)) {
        if (attempt.owner !== owner) throw new Error("Authentication source is busy");
        return structuredClone(attempt.snapshot);
      }
    if (source.saving)
      throw new Error("Authentication is finishing; wait for save or reload the source plugin");
    if (!source.metadata.methods.some((method) => method.id === methodId))
      throw new Error("Unknown authentication method");
    if (this.attempts.size >= 100) throw new Error("Too many authentication attempts; retry later");
    const id = randomUUID();
    const attempt: Attempt = {
      snapshot: {
        id,
        sourceId,
        methodId,
        state: "starting",
        deadline: new Date(this.now() + (this.options.attemptMs ?? 600_000)).toISOString(),
      },
      owner,
      pluginId: source.pluginId,
      source,
      committed: false,
      timer: setTimeout(() => {
        this.finish({ attempt, state: "expired" });
        source.port.cancel(id);
      }, this.options.attemptMs ?? 600_000),
    };
    this.attempts.set(id, attempt);
    void source.port.call("authenticate", { attemptId: id, methodId }, source.lifetime.signal).then(
      (output) => {
        if (source.saving === attempt) source.saving = undefined;
        this.forgetRetired(source);
        if (!active(attempt)) {
          this.retain(attempt);
          this.changed(sourceId);
          return undefined;
        }
        const failure = z.object({ failure: z.string().min(1).max(1024) }).safeParse(output);
        if (failure.success) this.finish({ attempt, state: "failed", error: failure.data.failure });
        else if (attempt.committed) this.finish({ attempt, state: "succeeded" });
        else
          this.finish({
            attempt,
            state: "failed",
            error: "Authentication completed without saving",
          });
        this.changed(sourceId);
        return undefined;
      },
      () => {
        if (source.saving === attempt) source.saving = undefined;
        this.forgetRetired(source);
        if (active(attempt))
          this.finish({
            attempt,
            state: "failed",
            error: "Authentication failed; check source status and retry",
          });
        else this.retain(attempt);
        this.changed(sourceId);
        return undefined;
      },
    );
    return structuredClone(attempt.snapshot);
  }
  private owned({ owner, id }: { owner: string; id: string }): Attempt {
    const attempt = this.attempts.get(id);
    if (!attempt || attempt.owner !== owner)
      throw new Error("Authentication attempt is unavailable");
    return attempt;
  }
  get({ owner, id }: { owner: string; id: string }): AuthAttempt {
    return structuredClone(this.owned({ owner, id }).snapshot);
  }
  observe({
    owner,
    id,
    listener,
  }: {
    owner: string;
    id: string;
    listener: (attempt: AuthAttempt) => void;
  }): () => void {
    this.owned({ owner, id });
    let listeners = this.attemptListeners.get(id);
    if (!listeners) this.attemptListeners.set(id, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.attemptListeners.delete(id);
    };
  }
  private expireIfNeeded(attempt: Attempt): void {
    if (!active(attempt) || attempt.snapshot.state === "finishing") return;
    const deadline = Math.min(
      Date.parse(attempt.snapshot.deadline),
      attempt.snapshot.step?.expiresAt ? Date.parse(attempt.snapshot.step.expiresAt) : Infinity,
    );
    if (this.now() < deadline) return;
    this.finish({ attempt, state: "expired" });
    attempt.source.port.cancel(attempt.snapshot.id);
  }
  private workerAttempt({ pluginId, id }: { pluginId: string; id: string }): Attempt {
    const attempt = this.attempts.get(id);
    if (attempt) this.expireIfNeeded(attempt);
    if (
      !attempt ||
      attempt.pluginId !== pluginId ||
      !active(attempt) ||
      attempt.snapshot.state === "finishing"
    )
      throw new Error("Attempt is not active");
    return attempt;
  }
  publish({ pluginId, id, raw }: { pluginId: string; id: string; raw: unknown }): void {
    const attempt = this.workerAttempt({ pluginId, id });
    const step = AuthStepSchema.parse(raw);
    this.clearPrompt(attempt);
    attempt.snapshot = { ...attempt.snapshot, state: "waiting", step, prompt: undefined };
    if (step.expiresAt) {
      const remaining = Date.parse(step.expiresAt) - this.now();
      if (remaining <= 0) {
        this.finish({ attempt, state: "expired" });
        attempt.source.port.cancel(id);
        return;
      }
      attempt.promptTimer = setTimeout(
        () => {
          this.finish({ attempt, state: "expired" });
          attempt.source.port.cancel(id);
        },
        Math.min(remaining, 2_147_483_647),
      );
    }
    this.emitAttempt(attempt);
  }
  requestInput({
    pluginId,
    id,
    raw,
  }: {
    pluginId: string;
    id: string;
    raw: unknown;
  }): Promise<string> {
    const input = z
      .object({ label: z.string().max(256), secret: z.boolean() })
      .parse((raw as { input: unknown }).input);
    this.publish({ pluginId, id, raw });
    const attempt = this.workerAttempt({ pluginId, id });
    attempt.snapshot.prompt = { ...input, id: randomUUID() };
    const promise = new Promise<string>((resolve, reject) => {
      attempt.input = { resolve, reject };
    });
    this.emitAttempt(attempt);
    return promise;
  }
  input({
    owner,
    id,
    promptId,
    value,
  }: {
    owner: string;
    id: string;
    promptId: string;
    value: string;
  }): AuthAttempt {
    const attempt = this.owned({ owner, id });
    this.expireIfNeeded(attempt);
    if (
      attempt.snapshot.state !== "waiting" ||
      !attempt.input ||
      attempt.snapshot.prompt?.id !== promptId
    )
      throw new Error("Authentication prompt is stale");
    const waiter = attempt.input;
    attempt.input = undefined;
    attempt.snapshot.prompt = undefined;
    waiter.resolve(value);
    this.emitAttempt(attempt);
    return structuredClone(attempt.snapshot);
  }
  admitCommit({ pluginId, id }: { pluginId: string; id: string }): void {
    const attempt = this.workerAttempt({ pluginId, id });
    if (this.now() >= Date.parse(attempt.snapshot.deadline)) {
      this.finish({ attempt, state: "expired" });
      throw new Error("Attempt is not active");
    }
    attempt.source.saving = attempt;
    this.clearPrompt(attempt);
    clearTimeout(attempt.timer);
    attempt.snapshot = {
      ...attempt.snapshot,
      state: "finishing",
      step: undefined,
      prompt: undefined,
    };
    this.emitAttempt(attempt);
    // Admission is irrevocable. Bound presentation; the writer remains owned until actual settlement.
    attempt.timer = setTimeout(() => {
      this.finish({
        attempt,
        state: "failed",
        error: "Authentication save timed out; result unknown. Check source status",
      });
      this.changed(attempt.snapshot.sourceId);
    }, this.options.finalizationMs ?? 30_000);
  }
  saved({ pluginId, id }: { pluginId: string; id: string }): void {
    const attempt = this.attempts.get(id);
    if (!attempt || attempt.pluginId !== pluginId || attempt.source.saving !== attempt)
      throw new Error("Attempt is not finalizing");
    attempt.committed = true;
  }
  cancel({ owner, id }: { owner: string; id: string }): {
    outcome: "cancelled" | "too_late" | "terminal";
    attempt: AuthAttempt;
  } {
    const attempt = this.owned({ owner, id });
    if (attempt.source.saving === attempt)
      return { outcome: "too_late", attempt: structuredClone(attempt.snapshot) };
    if (!active(attempt))
      return { outcome: "terminal", attempt: structuredClone(attempt.snapshot) };
    this.finish({ attempt, state: "cancelled" });
    attempt.source.port.cancel(id);
    return { outcome: "cancelled", attempt: structuredClone(attempt.snapshot) };
  }
  async disconnect({
    owner,
    sourceId,
    revoke,
  }: {
    owner: string;
    sourceId: string;
    revoke: boolean;
  }): Promise<void> {
    const source = this.sources.get(sourceId);
    if (!source) throw new Error("Authentication source is unavailable");
    if (source.saving) {
      if (source.saving.owner !== owner) throw new Error("Authentication source is busy");
      throw new Error("Authentication is finishing; wait for save or reload the source plugin");
    }
    if (source.mutating) throw new Error("Authentication source is busy");
    if (revoke && !source.metadata.supportsRevoke) throw new Error("Revocation is unavailable");
    for (const attempt of this.attempts.values())
      if (attempt.source === source && active(attempt)) {
        if (attempt.owner !== owner) throw new Error("Authentication source is busy");
        if (attempt.snapshot.state === "finishing") throw new Error("Authentication is finishing");
        this.finish({ attempt, state: "cancelled" });
        source.port.cancel(attempt.snapshot.id);
      }
    source.mutating = true;
    try {
      if (revoke) await source.port.call("revoke", {}, source.lifetime.signal);
      await source.port.call("disconnect", {}, source.lifetime.signal);
    } catch {
      throw new Error(
        revoke
          ? "Unable to revoke authentication; local login retained"
          : "Unable to disconnect authentication",
      );
    } finally {
      source.mutating = false;
      this.forgetRetired(source);
      this.changed(sourceId);
    }
  }
  private forgetRetired(source: Source): void {
    if (
      !source.saving &&
      !source.mutating &&
      this.retiringSources.get(source.metadata.id) === source
    )
      this.retiringSources.delete(source.metadata.id);
  }
  private clearPrompt(attempt: Attempt): void {
    clearTimeout(attempt.promptTimer);
    attempt.input?.reject(new Error("Authentication prompt ended"));
    attempt.input = undefined;
  }
  private finish({
    attempt,
    state,
    error,
  }: {
    attempt: Attempt;
    state: AuthAttempt["state"];
    error?: string;
  }): void {
    this.clearPrompt(attempt);
    clearTimeout(attempt.timer);
    attempt.snapshot = { ...attempt.snapshot, state, step: undefined, prompt: undefined, error };
    this.emitAttempt(attempt);
    this.retain(attempt);
  }
  private retain(attempt: Attempt): void {
    if (this.attempts.get(attempt.snapshot.id) !== attempt) return;
    clearTimeout(attempt.retention);
    attempt.retention = setTimeout(() => {
      attempt.retention = undefined;
      // Public timeout does not retire an admitted writer or its private acknowledgement.
      if (attempt.source.saving === attempt) return;
      this.attempts.delete(attempt.snapshot.id);
      this.attemptListeners.delete(attempt.snapshot.id);
    }, this.options.retentionMs ?? 300_000);
  }
  private emitAttempt(attempt: Attempt): void {
    for (const listener of this.attemptListeners.get(attempt.snapshot.id) ?? [])
      listener(structuredClone(attempt.snapshot));
  }
  close(): void {
    for (const source of this.sources.values()) {
      source.lifetime.abort();
      clearTimeout(source.expiry);
    }
    for (const attempt of this.attempts.values()) {
      this.clearPrompt(attempt);
      clearTimeout(attempt.timer);
      clearTimeout(attempt.retention);
      attempt.source.port.cancel(attempt.snapshot.id);
    }
    this.sources.clear();
    this.retiringSources.clear();
    this.attempts.clear();
    this.listeners.clear();
    this.attemptListeners.clear();
  }
}

export {
  AuthenticationSession,
  createAuthenticationSession,
  isAuthenticationRequest,
} from "./internal/session.js";

export { createAuthenticationPluginBridge } from "./internal/plugin-bridge.js";
