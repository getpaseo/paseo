import { randomUUID } from "node:crypto";
import type { AuthenticationSource } from "@getpaseo/plugin/server/authentication";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  AuthProblemSchema,
  AuthStatusSchema,
  AuthStepSchema,
  type AuthAttempt,
  type AuthSource,
  type AuthStatus,
} from "@getpaseo/protocol/messages";
import type { AuthAttemptState, AuthStep } from "@getpaseo/protocol/authentication";
import { z } from "zod";
import type { Logger } from "pino";
import {
  executeAuthenticationSourceOperation,
  validateAuthenticationSource,
  validateSourceRegistration,
} from "./internal/source-adapter.js";

export interface AuthenticationSourceCall {
  operation: "status" | "authenticate" | "acquire" | "disconnect" | "revoke";
  input: unknown;
  signal: AbortSignal;
}
export interface AuthenticationSourcePort {
  call(request: AuthenticationSourceCall): Promise<unknown>;
  cancel(attemptId: string): void;
}
export interface AuthenticationSourceRegistration {
  changed(): void;
  unregister(): void;
}
type Metadata = Omit<AuthSource, "status">;
interface Source {
  metadata: Metadata;
  credentialBindingKey?: string;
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
// `AuthAttempt` is the tolerant received shape; the host only produces states and steps it defines.
type AttemptSnapshot = AuthAttempt & { state: AuthAttemptState; step?: AuthStep };
interface Attempt {
  snapshot: AttemptSnapshot;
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

const PROBE_DEADLINE_MS = 30_000;

function active(attempt: Attempt): boolean {
  return ["starting", "waiting", "finishing"].includes(attempt.snapshot.state);
}

/** Owns attempts and safe observations. Registered sources own credentials and vendor decisions. */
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
  private registerInternal({
    metadata,
    credentialBindingKey,
    port,
    pluginId,
  }: {
    metadata: Metadata;
    credentialBindingKey?: string;
    port: AuthenticationSourcePort;
    pluginId: string;
  }): Source {
    const { metadata: parsed, credentialBindingKey: parsedBindingKey } = validateSourceRegistration(
      {
        metadata,
        credentialBindingKey,
      },
    );
    const retiring = this.retiringSources.get(parsed.id);
    if (retiring?.saving || retiring?.mutating) throw new Error("Authentication is finishing");
    if (this.sources.has(parsed.id))
      throw new Error(`Duplicate authentication source: ${parsed.id}`);
    const source: Source = {
      metadata: parsed,
      credentialBindingKey: parsedBindingKey,
      port,
      pluginId,
      lifetime: new AbortController(),
      status: { status: "unavailable", message: "Checking authentication" },
      revision: 0,
      mutating: false,
    };
    this.sources.set(parsed.id, source);
    this.refreshStatus(parsed.id);
    return source;
  }
  register({
    metadata,
    credentialBindingKey,
    port,
    pluginId,
  }: {
    metadata: Metadata;
    credentialBindingKey?: string;
    port: AuthenticationSourcePort;
    pluginId: string;
  }): void {
    this.registerInternal({ metadata, credentialBindingKey, port, pluginId });
  }
  registerSource<T extends JsonValue>(
    source: AuthenticationSource<T>,
    options?: { credentialBindingKey?: string; ownerId?: string },
  ): AuthenticationSourceRegistration {
    const validated = validateAuthenticationSource(source);
    const credentialBindingKey = options?.credentialBindingKey ?? validated.credentialBindingKey;
    const ownerId = options?.ownerId ?? `in-process:${validated.metadata.id}:${randomUUID()}`;
    const inProcessAttempts = new Map<string, AbortController>();
    const port: AuthenticationSourcePort = {
      call: async ({ operation, input, signal }) => {
        const controller = new AbortController();
        const abort = () => controller.abort(signal.reason);
        if (signal.aborted) {
          controller.abort(signal.reason);
        } else {
          signal.addEventListener("abort", abort, { once: true });
        }
        let attemptId: string | undefined;
        if (operation === "authenticate") {
          attemptId = z.object({ attemptId: z.string() }).parse(input).attemptId;
          inProcessAttempts.set(attemptId, controller);
        }
        try {
          const execution = executeAuthenticationSourceOperation({
            source: source as AuthenticationSource<JsonValue>,
            operation,
            input,
            signal: controller.signal,
            flowCallbacks: {
              publish: (id, step) => {
                try {
                  this.publish({ pluginId: ownerId, id, raw: step });
                } catch {
                  controller.abort();
                }
              },
              requestInput: (id, step) => this.requestInput({ pluginId: ownerId, id, raw: step }),
              admitCommit: async (id) => {
                this.admitCommit({ pluginId: ownerId, id });
              },
              saved: async (id) => {
                this.saved({ pluginId: ownerId, id });
              },
            },
          });
          return await execution;
        } finally {
          signal.removeEventListener("abort", abort);
          if (attemptId !== undefined) inProcessAttempts.delete(attemptId);
        }
      },
      cancel: (attemptId) => {
        inProcessAttempts.get(attemptId)?.abort();
      },
    };
    const registered = this.registerInternal({
      metadata: validated.metadata,
      credentialBindingKey,
      port,
      pluginId: ownerId,
    });
    return {
      changed: () => {
        if (this.sources.get(validated.metadata.id) === registered) {
          this.changed(validated.metadata.id);
        }
      },
      unregister: () => {
        if (this.sources.get(validated.metadata.id) === registered) {
          this.retireSource(validated.metadata.id, registered);
        }
      },
    };
  }
  private retireSource(id: string, source: Source): void {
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
  unregisterPlugin(pluginId: string): void {
    for (const [id, source] of this.sources) {
      if (source.pluginId !== pluginId) continue;
      this.retireSource(id, source);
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
  private sharesBinding(a: Source, b: Source): boolean {
    return (
      a.credentialBindingKey !== undefined &&
      b.credentialBindingKey !== undefined &&
      a.credentialBindingKey === b.credentialBindingKey
    );
  }
  private findActiveSiblingSave(source: Source): Attempt | undefined {
    if (!source.credentialBindingKey) return undefined;
    for (const candidate of [...this.sources.values(), ...this.retiringSources.values()]) {
      if (candidate !== source && this.sharesBinding(source, candidate) && candidate.saving) {
        return candidate.saving;
      }
    }
    return undefined;
  }
  private hasActiveSiblingMutationOrAttempt(source: Source): boolean {
    if (!source.credentialBindingKey) return false;
    for (const candidate of [...this.sources.values(), ...this.retiringSources.values()]) {
      if (candidate !== source && this.sharesBinding(source, candidate) && candidate.mutating) {
        return true;
      }
    }
    for (const attempt of this.attempts.values()) {
      if (
        attempt.source !== source &&
        this.sharesBinding(source, attempt.source) &&
        active(attempt)
      ) {
        return true;
      }
    }
    return false;
  }
  changed(id: string): void {
    const source = this.sources.get(id);
    if (!source) return;
    this.notify(id);
    this.refreshStatus(id);
    this.notifySiblings(source);
  }
  private notifyChangedForSource(source: Source): void {
    const id = source.metadata.id;
    if (this.sources.get(id) === source) {
      this.changed(id);
      return;
    }
    this.notifySiblings(source);
  }
  private notifySiblings(source: Source): void {
    if (!source.credentialBindingKey) return;
    for (const sibling of this.sources.values()) {
      if (sibling !== source && this.sharesBinding(source, sibling)) {
        this.notify(sibling.metadata.id);
        this.refreshStatus(sibling.metadata.id);
      }
    }
  }
  private refreshSiblings(source: Source): void {
    if (!source.credentialBindingKey) return;
    for (const sibling of this.sources.values()) {
      if (sibling !== source && this.sharesBinding(source, sibling)) {
        this.refreshStatus(sibling.metadata.id);
      }
    }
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
  /**
   * The one deadline and cancellation policy for status and acquisition probes: a hung or
   * cancellation-ignoring handler cannot wedge a check. Adapters only forward the signal and clean
   * up their transport. Writes never come through here; an admitted write stays a writer until its
   * real response.
   */
  private async probe({
    source,
    operation,
    input,
    signal,
  }: {
    source: Source;
    operation: "status" | "acquire";
    input: unknown;
    signal: AbortSignal;
  }): Promise<unknown> {
    const controller = new AbortController();
    const stop = () => controller.abort(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(() => controller.abort(), PROBE_DEADLINE_MS);
    const abandoned = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(new Error("Authentication operation aborted")),
        { once: true },
      );
      if (controller.signal.aborted) reject(new Error("Authentication operation aborted"));
    });
    try {
      const call = source.port.call({ operation, input, signal: controller.signal });
      void call.catch(() => {});
      return await Promise.race([call, abandoned]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
  private async check(source: Source): Promise<number> {
    let revision: number;
    do {
      revision = source.revision;
      let status: AuthStatus;
      try {
        status = AuthStatusSchema.parse(
          await this.probe({
            source,
            operation: "status",
            input: {},
            signal: source.lifetime.signal,
          }),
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
      if (source.metadata.credentialType === undefined) {
        outcome = "unavailable";
        return {
          status: "unavailable",
          message: "Authentication source does not provide credentials",
        };
      }
      if (source.metadata.credentialType !== request.credentialType) {
        outcome = "format_mismatch";
        throw new Error("Credential type mismatch");
      }
      const lifetime = AbortSignal.any([signal, source.lifetime.signal]);
      lifetime.throwIfAborted();
      let result: z.infer<typeof problemSchema>;
      try {
        result = problemSchema.parse(
          await this.probe({
            source,
            operation: "acquire",
            input: { forceRefresh: request.forceRefresh },
            signal: lifetime,
          }),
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
      if (request.forceRefresh || result.status !== "available") {
        this.refreshSiblings(source);
      }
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
    isLocalClient = false,
  }: {
    owner: string;
    sourceId: string;
    methodId: string;
    isLocalClient?: boolean;
  }): AuthAttempt {
    const source = this.sources.get(sourceId);
    if (!source) throw new Error("Authentication source is unavailable");
    if (source.mutating) throw new Error("Authentication source is busy");
    for (const attempt of this.attempts.values())
      if (attempt.source === source && active(attempt)) {
        if (attempt.owner !== owner) throw new Error("Authentication source is busy");
        return structuredClone(attempt.snapshot);
      }
    const activeSave = source.saving ?? this.findActiveSiblingSave(source);
    if (activeSave) {
      if (activeSave.owner !== owner && active(activeSave)) {
        throw new Error("Authentication source is busy");
      }
      throw new Error("Authentication is finishing; wait for save or reload the source plugin");
    }
    if (this.hasActiveSiblingMutationOrAttempt(source))
      throw new Error("Authentication source is busy");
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
    void source.port
      .call({
        operation: "authenticate",
        input: { attemptId: id, methodId, isLocalClient },
        signal: source.lifetime.signal,
      })
      .then(
        (output) => this.settleAuthenticate({ attempt, result: { output } }),
        () => this.settleAuthenticate({ attempt, result: { rejected: true } }),
      );
    return structuredClone(attempt.snapshot);
  }
  /**
   * The one place an attempt's authenticate call ends. Only an admitted save can have changed the
   * account, so only it announces a change; a cancelled or failed attempt that never reached
   * admission leaves the connected account, its catalogs and its usage untouched.
   */
  private settleAuthenticate({
    attempt,
    result,
  }: {
    attempt: Attempt;
    result: { output: unknown } | { rejected: true };
  }): void {
    const { source } = attempt;
    const admitted = source.saving === attempt;
    if (admitted) source.saving = undefined;
    this.forgetRetired(source);
    if (active(attempt)) this.finish({ attempt, ...this.authenticateOutcome({ attempt, result }) });
    else this.retain(attempt);
    if (admitted) this.notifyChangedForSource(source);
  }
  private authenticateOutcome({
    attempt,
    result,
  }: {
    attempt: Attempt;
    result: { output: unknown } | { rejected: true };
  }): { state: "failed"; error: string } | { state: "succeeded" } {
    if ("rejected" in result)
      return { state: "failed", error: "Authentication failed; check source status and retry" };
    const failure = z.object({ failure: z.string().min(1).max(1024) }).safeParse(result.output);
    if (failure.success) return { state: "failed", error: failure.data.failure };
    if (attempt.committed) return { state: "succeeded" };
    return { state: "failed", error: "Authentication completed without saving" };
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
      this.notifyChangedForSource(attempt.source);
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
    const activeSave = source.saving ?? this.findActiveSiblingSave(source);
    if (activeSave) {
      if (activeSave.owner !== owner && active(activeSave)) {
        throw new Error("Authentication source is busy");
      }
      throw new Error("Authentication is finishing; wait for save or reload the source plugin");
    }
    if (source.mutating || this.hasActiveSiblingMutationOrAttempt(source))
      throw new Error("Authentication source is busy");
    if (revoke && !source.metadata.supportsRevoke) throw new Error("Revocation is unavailable");
    for (const attempt of this.attempts.values())
      if (attempt.source === source && active(attempt)) {
        if (attempt.owner !== owner) throw new Error("Authentication source is busy");
        if (attempt.snapshot.state === "finishing") throw new Error("Authentication is finishing");
        this.finish({ attempt, state: "cancelled" });
        source.port.cancel(attempt.snapshot.id);
      }
    source.mutating = true;
    let revoked = false;
    try {
      if (revoke) {
        await source.port.call({ operation: "revoke", input: {}, signal: source.lifetime.signal });
        revoked = true;
      }
      await source.port.call({
        operation: "disconnect",
        input: {},
        signal: source.lifetime.signal,
      });
    } catch {
      if (revoked)
        throw new Error(
          "Authentication was revoked, but the local login could not be cleared; disconnect to finish",
        );
      throw new Error(
        revoke
          ? "Unable to revoke authentication; local login retained"
          : "Unable to disconnect authentication",
      );
    } finally {
      source.mutating = false;
      this.forgetRetired(source);
      this.notifyChangedForSource(source);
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
    state: AuthAttemptState;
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
