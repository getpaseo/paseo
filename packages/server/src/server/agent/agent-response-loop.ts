import { access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { z } from "zod";
import type { ErrorObject } from "ajv";
import type { AgentProvider, AgentSessionConfig } from "./agent-sdk-types.js";
import type { AgentManager } from "./agent-manager.js";

const require = createRequire(import.meta.url);

export interface StructuredGenerationLogger {
  info: (obj: object, msg?: string) => void;
  warn: (obj: object, msg?: string) => void;
}

export type JsonSchema = Record<string, unknown>;

export type AgentCaller = (prompt: string) => Promise<string>;

export class StructuredAgentResponseError extends Error {
  readonly lastResponse: string;
  readonly validationErrors: string[];

  constructor(message: string, options: { lastResponse: string; validationErrors: string[] }) {
    super(message);
    this.name = "StructuredAgentResponseError";
    this.lastResponse = options.lastResponse;
    this.validationErrors = options.validationErrors;
  }
}

export interface StructuredGenerationProvider {
  provider: AgentProvider;
  baseProvider?: AgentProvider;
  model?: string;
  thinkingOptionId?: string;
}

export interface StructuredGenerationAttempt {
  provider: AgentProvider;
  model: string | null;
  available: boolean;
  error: string | null;
  // Never run because an earlier candidate spent the shared deadline. Distinct
  // from `available: false`, which means the provider itself is unusable.
  skipped?: boolean;
}

// Metadata generation runs headless on an internal agent with no UI, so a
// stalled turn (for example an unanswerable permission prompt) never reaches
// the `finally` cleanup block and pins the provider CLI child (~250MB for
// `claude`) forever. Generous default so large prompts (e.g. 200k-char PR
// patches) still complete while bounding any hang.
export const DEFAULT_STRUCTURED_GENERATION_TIMEOUT_MS = 300_000;

// Cooldown for Automatic-mode candidates rejected by provider access/policy
// errors (for example HTTP 403 "Model access is disabled"). Prevents repeated
// workspace auto-naming from opening doomed sessions on every run while still
// retrying automatically after the cooldown window if access is later enabled.
export const DEFAULT_STRUCTURED_GENERATION_MODEL_REJECTION_TTL_MS = 15 * 60_000;

interface RejectedStructuredCandidate {
  provider: AgentProvider;
  expiresAt: number;
}

interface RejectedCandidateStore {
  entries: Map<string, RejectedStructuredCandidate>;
  providerGeneration: Map<AgentProvider, number>;
  allGeneration: number;
}

const rejectedCandidatesByManager = new WeakMap<object, RejectedCandidateStore>();

function getRejectedCandidateStore(manager: object): RejectedCandidateStore {
  let store = rejectedCandidatesByManager.get(manager);
  if (!store) {
    store = {
      entries: new Map(),
      providerGeneration: new Map(),
      allGeneration: 0,
    };
    rejectedCandidatesByManager.set(manager, store);
  }
  return store;
}

function readProviderGeneration(
  store: RejectedCandidateStore | null,
  provider: AgentProvider,
): number {
  if (!store) {
    return 0;
  }
  return store.allGeneration + (store.providerGeneration.get(provider) ?? 0);
}

export function clearRejectedStructuredGenerationModels(
  manager: object,
  provider?: AgentProvider,
): void {
  const store = getRejectedCandidateStore(manager);
  if (provider === undefined) {
    store.entries.clear();
    store.allGeneration += 1;
    return;
  }
  for (const [key, entry] of store.entries.entries()) {
    if (entry.provider === provider) {
      store.entries.delete(key);
    }
  }
  store.providerGeneration.set(provider, (store.providerGeneration.get(provider) ?? 0) + 1);
}

const OPENCODE_PROJECT_CONFIG_FILES = [
  "opencode.json",
  "opencode.jsonc",
  join(".opencode", "opencode.json"),
  join(".opencode", "opencode.jsonc"),
] as const;

async function pathExists(candidatePath: string): Promise<boolean> {
  try {
    await access(candidatePath);
    return true;
  } catch {
    return false;
  }
}

export async function resolveStructuredGenerationCooldownScope(cwd?: string): Promise<string> {
  const trimmed = cwd?.trim();
  if (!trimmed) {
    return "global";
  }
  let dir = resolve(trimmed);
  while (true) {
    for (const rel of OPENCODE_PROJECT_CONFIG_FILES) {
      const candidatePath = join(dir, rel);
      if (await pathExists(candidatePath)) {
        return `config:${candidatePath}`;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return "global";
    }
    dir = parent;
  }
}

function resolveCooldownScopeKey(provider: AgentProvider, openCodeScope?: string): string {
  if (provider === "opencode" && openCodeScope) {
    return openCodeScope;
  }
  return "global";
}

export function isStructuredGenerationModelRejected(
  manager: object,
  candidate: StructuredGenerationProvider,
  options?: { scopeKey?: string; nowMs?: number } | number,
): boolean {
  const store = rejectedCandidatesByManager.get(manager) ?? null;
  const scopeKey = typeof options === "object" ? options.scopeKey : undefined;
  const nowMs = typeof options === "number" ? options : (options?.nowMs ?? Date.now());
  return hasActiveModelRejection(store, candidate, nowMs, scopeKey);
}

function rejectedCandidateKey(
  candidate: StructuredGenerationProvider,
  openCodeScope?: string,
): string | null {
  const model = candidate.model?.trim();
  if (!model) {
    return null;
  }
  const thinking = candidate.thinkingOptionId?.trim() ?? "";
  const scope = resolveCooldownScopeKey(
    candidate.baseProvider ?? candidate.provider,
    openCodeScope,
  );
  return `${candidate.provider}\0${scope}\0${model}\0${thinking}`;
}

const TRANSIENT_OR_AUTH_ERROR_PATTERNS: readonly RegExp[] = [
  /\b(?:code|status(?:\s+code)?)\s*[:=]\s*(?:401|408|429|5\d\d)\b/i,
  /\b(?:HTTP|status)\s+(?:401|408|429|5\d\d)\b/i,
  /\b(?:retry\s+later|temporaril(?:y)?|rate\s*limit(?:ed)?|too\s+many\s+requests|overloaded|timed?\s*out)\b/i,
];

const NON_TRANSIENT_MODEL_REJECTION_PATTERNS: readonly RegExp[] = [
  /\bmodel access is disabled\b/i,
  /\baccess (?:to )?(?:this )?model is (?:disabled|denied|forbidden)\b/i,
  /\bdoes not have access to (?:the )?model\b/i,
  /\bmodel[_ ]not[_ ]found\b/i,
  /\bmodel\s+["'`]?[^\s"'`]+["'`]?\s+not\s+found\b/i,
  /\bmodel is not (?:supported|enabled)\b/i,
  /\bmodel\b[^.\n]*\bnot (?:allowed|enabled) (?:for|in) this (?:workspace|account|organization)\b/i,
  /^\s*(?:unexpected\s+)?(?:HTTP|status(?:\s+code)?|code)\s*[:=]?\s+403(?:\s+Forbidden)?\s*$/i,
];

function stripPartialResponseDiagnostic(message: string): string {
  return message
    .replace(/(?:,\s*|\(\s*)partial="[^"\\]*(?:\\.[^"\\]*)*"\)?/gi, "")
    .replace(/\s*\(partial=[\s\S]*$/i, "")
    .replace(/\npartial\s*:[\s\S]*$/i, "");
}

function isNonTransientModelRejectionError(error: unknown): boolean {
  if (
    error instanceof StructuredAgentTimeoutError ||
    error instanceof StructuredAgentResponseError
  ) {
    return false;
  }
  const message = stripPartialResponseDiagnostic(errorMessage(error));
  if (TRANSIENT_OR_AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(message))) {
    return false;
  }
  return NON_TRANSIENT_MODEL_REJECTION_PATTERNS.some((pattern) => pattern.test(message));
}

function pruneExpiredModelRejections(store: RejectedCandidateStore, nowMs: number): void {
  for (const [key, entry] of store.entries.entries()) {
    if (entry.expiresAt <= nowMs) {
      store.entries.delete(key);
    }
  }
}

function hasActiveModelRejection(
  store: RejectedCandidateStore | null,
  candidate: StructuredGenerationProvider,
  nowMs: number,
  cwd?: string,
): boolean {
  if (!store) {
    return false;
  }
  pruneExpiredModelRejections(store, nowMs);
  const key = rejectedCandidateKey(candidate, cwd);
  if (!key) {
    return false;
  }
  const entry = store.entries.get(key);
  return entry !== undefined && entry.expiresAt > nowMs;
}

function clearActiveModelRejection(
  store: RejectedCandidateStore | null,
  candidate: StructuredGenerationProvider,
  generationAtStart: number,
  cwd?: string,
): void {
  if (!store || readProviderGeneration(store, candidate.provider) !== generationAtStart) {
    return;
  }
  const key = rejectedCandidateKey(candidate, cwd);
  if (key) {
    store.entries.delete(key);
  }
}

function recordModelRejectionIfApplicable(
  store: RejectedCandidateStore | null,
  candidate: StructuredGenerationProvider,
  error: unknown,
  nowMs: number,
  expiresAt: number,
  generationAtStart: number,
  cwd?: string,
): void {
  if (!store || readProviderGeneration(store, candidate.provider) !== generationAtStart) {
    return;
  }
  pruneExpiredModelRejections(store, nowMs);
  const key = rejectedCandidateKey(candidate, cwd);
  if (key && isNonTransientModelRejectionError(error)) {
    store.entries.set(key, { provider: candidate.provider, expiresAt });
  }
}

function buildStructuredCandidateConfig(
  cwd: string,
  candidate: StructuredGenerationProvider,
  overrides: StructuredAgentGenerationWithFallbackOptions<unknown>["agentConfigOverrides"],
): AgentSessionConfig {
  return {
    ...overrides,
    provider: candidate.provider,
    cwd,
    ...(candidate.model ? { model: candidate.model } : {}),
    ...(candidate.thinkingOptionId ? { thinkingOptionId: candidate.thinkingOptionId } : {}),
  };
}

export class StructuredAgentTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Structured generation timed out after ${timeoutMs}ms`);
    this.name = "StructuredAgentTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class StructuredAgentFallbackError extends Error {
  readonly attempts: StructuredGenerationAttempt[];

  constructor(attempts: StructuredGenerationAttempt[]) {
    const summary = attempts
      .map((attempt) => {
        const modelSuffix = attempt.model ? ` (${attempt.model})` : "";
        if (attempt.skipped) {
          return `${attempt.provider}${modelSuffix}: skipped${attempt.error ? ` (${attempt.error})` : ""}`;
        }
        if (!attempt.available) {
          return `${attempt.provider}${modelSuffix}: unavailable${attempt.error ? ` (${attempt.error})` : ""}`;
        }
        return `${attempt.provider}${modelSuffix}: failed${attempt.error ? ` (${attempt.error})` : ""}`;
      })
      .join("; ");

    super(
      summary.length > 0
        ? `Structured generation failed for all providers: ${summary}`
        : "Structured generation failed for all providers",
    );
    this.name = "StructuredAgentFallbackError";
    this.attempts = attempts;
  }
}

export interface StructuredAgentResponseOptions<T> {
  caller: AgentCaller;
  prompt: string;
  schema: z.ZodType<T> | JsonSchema;
  maxRetries?: number;
  schemaName?: string;
}

export interface StructuredAgentGenerationOptions<T> {
  manager: AgentManager;
  agentConfig: AgentSessionConfig;
  agentId?: string;
  persistSession?: boolean;
  prompt: string;
  schema: z.ZodType<T> | JsonSchema;
  maxRetries?: number;
  schemaName?: string;
  timeoutMs?: number;
}

export interface StructuredAgentGenerationWithFallbackOptions<T> {
  manager: AgentManager;
  cwd: string;
  prompt: string;
  schema: z.ZodType<T> | JsonSchema;
  providers: readonly StructuredGenerationProvider[];
  agentConfigOverrides?: Omit<
    AgentSessionConfig,
    "provider" | "cwd" | "model" | "thinkingOptionId"
  >;
  persistSession?: boolean;
  maxRetries?: number;
  schemaName?: string;
  timeoutMs?: number;
  rememberRejectedModels?: boolean;
  rejectedModelCooldownMs?: number;
  now?: () => number;
  logger?: StructuredGenerationLogger;
  runner?: <TResult>(options: StructuredAgentGenerationOptions<TResult>) => Promise<TResult>;
}

// Re-export from the legacy module path so existing server consumers keep working.
export { DEFAULT_STRUCTURED_GENERATION_PROVIDERS } from "./structured-generation-providers.js";

interface SchemaValidator<T> {
  jsonSchema: JsonSchema;
  validate: (value: unknown) => { ok: true; value: T } | { ok: false; errors: string[] };
}

function isZodSchema(value: unknown): value is z.ZodType {
  return typeof (value as z.ZodType | undefined)?.safeParse === "function";
}

function buildZodValidator<T>(schema: z.ZodType, schemaName: string): SchemaValidator<T> {
  const jsonSchema = z.toJSONSchema(schema, {
    target: "draft-07",
    unrepresentable: "any",
    io: "input",
  }) as JsonSchema;
  if (typeof jsonSchema.title !== "string") {
    jsonSchema.title = schemaName;
  }
  return {
    jsonSchema,
    validate: (value) => {
      const result = schema.safeParse(value);
      if (result.success) {
        return { ok: true, value: result.data as T };
      }
      const errors = result.error.issues.map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${path}: ${issue.message}`;
      });
      return { ok: false, errors };
    },
  };
}

function buildJsonSchemaValidator<T>(schema: JsonSchema): SchemaValidator<T> {
  // Required here so Ajv loads with the first schema, while prompt building stays synchronous.
  const { Ajv } = require("ajv") as typeof import("ajv");
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  return {
    jsonSchema: schema,
    validate: (value) => {
      const ok = validate(value);
      if (ok) {
        return { ok: true, value: value as T };
      }
      const errors = (validate.errors ?? []).map((error: ErrorObject) => {
        const path =
          error.instancePath && error.instancePath.length > 0 ? error.instancePath : "(root)";
        const message = error.message ?? "is invalid";
        return `${path}: ${message}`;
      });
      return { ok: false, errors };
    },
  };
}

function buildValidator<T>(
  schema: z.ZodType<T> | JsonSchema,
  schemaName: string,
): SchemaValidator<T> {
  if (isZodSchema(schema)) {
    return buildZodValidator(schema, schemaName);
  }
  return buildJsonSchemaValidator(schema);
}

function buildBasePrompt(prompt: string, jsonSchema: JsonSchema): string {
  const schemaText = JSON.stringify(jsonSchema, null, 2);
  return [
    prompt.trim(),
    "",
    "You must respond with JSON only that matches this JSON Schema:",
    schemaText,
  ].join("\n");
}

export function buildStructuredAgentResponsePrompt(options: {
  prompt: string;
  schema: z.ZodType | JsonSchema;
  schemaName?: string;
}): string {
  const validator = buildValidator(options.schema, options.schemaName ?? "Response");
  return buildBasePrompt(options.prompt, validator.jsonSchema);
}

function buildRetryPrompt(basePrompt: string, errors: string[]): string {
  const formattedErrors = errors.map((error) => `- ${error}`).join("\n");
  return [
    basePrompt,
    "",
    "Previous response was invalid with validation errors:",
    formattedErrors.length > 0 ? formattedErrors : "- Unknown validation error",
    "",
    "Respond again with JSON only that matches the schema.",
  ].join("\n");
}

function extractJsonFromMarkdown(text: string): string {
  const fencedMatch = text.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
  if (fencedMatch) {
    return fencedMatch[1].trim();
  }

  const extracted = extractFirstJsonSnippet(text);
  if (extracted) {
    return extracted;
  }

  return text.trim();
}

function tryParseJson(candidate: string): string | null {
  try {
    JSON.parse(candidate);
    return candidate;
  } catch {
    return null;
  }
}

function extractBalancedJsonCandidate(source: string, start: number): string | null {
  const open = source[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === open) {
      depth += 1;
      continue;
    }
    if (ch !== close) {
      continue;
    }
    depth -= 1;
    if (depth !== 0) {
      continue;
    }
    const candidate = source.slice(start, i + 1).trim();
    const parsed = tryParseJson(candidate);
    if (parsed !== null) {
      return parsed;
    }
  }

  return null;
}

function extractFirstJsonSnippet(text: string): string | null {
  const source = text.trim();
  if (!source) {
    return null;
  }

  // Try to find the first valid JSON object/array within a larger response.
  // This is intentionally provider-agnostic and improves resilience when models
  // add extra prose before/after the JSON.
  const startIndexes: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{" || ch === "[") {
      startIndexes.push(i);
    }
  }

  for (const start of startIndexes) {
    const candidate = extractBalancedJsonCandidate(source, start);
    if (candidate !== null) {
      return candidate;
    }
  }

  return null;
}

export async function getStructuredAgentResponse<T>(
  options: StructuredAgentResponseOptions<T>,
): Promise<T> {
  const { caller, prompt, schema, maxRetries = 2, schemaName = "Response" } = options;
  const validator = buildValidator(schema, schemaName);
  const basePrompt = buildBasePrompt(prompt, validator.jsonSchema);

  let attemptPrompt = basePrompt;
  let lastResponse = "";
  let lastErrors: string[] = [];

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const response = await caller(attemptPrompt);
    lastResponse = response;
    const jsonText = extractJsonFromMarkdown(response);

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastErrors = [`Invalid JSON: ${message}`];
      if (attempt === maxRetries) {
        break;
      }
      attemptPrompt = buildRetryPrompt(basePrompt, lastErrors);
      continue;
    }

    const validation = validator.validate(parsed);
    if (validation.ok) {
      return validation.value;
    }

    lastErrors = validation.errors;
    if (attempt === maxRetries) {
      break;
    }
    attemptPrompt = buildRetryPrompt(basePrompt, lastErrors);
  }

  throw new StructuredAgentResponseError("Agent response did not match the required JSON schema", {
    lastResponse,
    validationErrors: lastErrors,
  });
}

export async function generateStructuredAgentResponse<T>(
  options: StructuredAgentGenerationOptions<T>,
): Promise<T> {
  const { manager, agentConfig, agentId, persistSession, prompt, schema, maxRetries, schemaName } =
    options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_STRUCTURED_GENERATION_TIMEOUT_MS;
  const agent = await manager.createAgent(agentConfig, agentId, {
    persistSession,
    workspaceId: undefined,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const caller: AgentCaller = async (nextPrompt) => {
      if (timedOut) {
        throw new StructuredAgentTimeoutError(timeoutMs);
      }
      const result = await manager.runAgent(agent.id, nextPrompt);
      if (typeof result.finalText === "string" && result.finalText.length > 0) {
        return result.finalText;
      }
      // Fallback for providers that may not populate finalText consistently.
      const lastAssistant = result.timeline.findLast((item) => item.type === "assistant_message");
      return lastAssistant?.text ?? "";
    };
    // One deadline covers every retry, so a model that stalls or keeps returning
    // invalid JSON cannot extend the run past the bound.
    return await Promise.race([
      getStructuredAgentResponse({
        caller,
        prompt,
        schema,
        maxRetries,
        schemaName,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new StructuredAgentTimeoutError(timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    try {
      await manager.closeAgent(agent.id);
    } catch {
      // ignore cleanup errors
    } finally {
      await manager.deleteAgentState(agent.id).catch(() => undefined);
    }
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function resolveRejectedCandidateCache(
  manager: object,
  rememberRejectedModels: boolean,
  rejectedModelCooldownMs: number,
): RejectedCandidateStore | null {
  return rememberRejectedModels && rejectedModelCooldownMs > 0
    ? getRejectedCandidateStore(manager)
    : null;
}

interface CandidateExecutionContext<T> {
  manager: AgentManager;
  cwd: string;
  openCodeScope: string;
  prompt: string;
  schema: z.ZodType<T> | JsonSchema;
  agentConfigOverrides: StructuredAgentGenerationWithFallbackOptions<T>["agentConfigOverrides"];
  persistSession?: boolean;
  maxRetries?: number;
  schemaName?: string;
  deadline: number;
  getNow: () => number;
  rejectedCache: RejectedCandidateStore | null;
  rejectedModelCooldownMs: number;
  logger?: StructuredGenerationLogger;
  runStructured: (input: StructuredAgentGenerationOptions<T>) => Promise<T>;
  attempts: StructuredGenerationAttempt[];
}

function recordDeadlineSkip<T>(
  ctx: CandidateExecutionContext<T>,
  candidate: StructuredGenerationProvider,
  available: boolean,
): void {
  ctx.attempts.push({
    provider: candidate.provider,
    model: candidate.model ?? null,
    available,
    error: "structured generation deadline exceeded",
    skipped: true,
  });
  ctx.logger?.warn(
    { provider: candidate.provider, model: candidate.model, schemaName: ctx.schemaName },
    "Structured generation: deadline spent, skipping remaining provider",
  );
}

async function tryStructuredCandidate<T>(
  ctx: CandidateExecutionContext<T>,
  candidate: StructuredGenerationProvider,
): Promise<{ ok: true; value: T } | { ok: false }> {
  if (hasActiveModelRejection(ctx.rejectedCache, candidate, ctx.getNow(), ctx.openCodeScope)) {
    ctx.attempts.push({
      provider: candidate.provider,
      model: candidate.model ?? null,
      available: true,
      error: "Skipped recently rejected model (cooldown active)",
      skipped: true,
    });
    return { ok: false };
  }

  if (ctx.deadline - ctx.getNow() <= 0) {
    recordDeadlineSkip(ctx, candidate, false);
    return { ok: false };
  }

  const availabilityEntry = await ctx.manager.getProviderAvailability(candidate.provider);
  if (!availabilityEntry.available) {
    ctx.attempts.push({
      provider: candidate.provider,
      model: candidate.model ?? null,
      available: false,
      error: availabilityEntry.error ?? null,
    });
    ctx.logger?.warn(
      {
        provider: candidate.provider,
        model: candidate.model,
        schemaName: ctx.schemaName,
        reason: availabilityEntry.error ?? "unavailable",
      },
      "Structured generation: skipping unavailable provider",
    );
    return { ok: false };
  }

  const remainingMs = ctx.deadline - ctx.getNow();
  if (remainingMs <= 0) {
    recordDeadlineSkip(ctx, candidate, true);
    return { ok: false };
  }

  const generationAtStart = readProviderGeneration(ctx.rejectedCache, candidate.provider);
  try {
    const value = await ctx.runStructured({
      manager: ctx.manager,
      prompt: ctx.prompt,
      schema: ctx.schema,
      maxRetries: ctx.maxRetries,
      schemaName: ctx.schemaName,
      persistSession: ctx.persistSession,
      timeoutMs: remainingMs,
      agentConfig: buildStructuredCandidateConfig(ctx.cwd, candidate, ctx.agentConfigOverrides),
    });
    clearActiveModelRejection(ctx.rejectedCache, candidate, generationAtStart, ctx.openCodeScope);
    if (ctx.attempts.some((attempt) => !attempt.skipped)) {
      ctx.logger?.info(
        {
          provider: candidate.provider,
          model: candidate.model,
          schemaName: ctx.schemaName,
          priorAttempts: ctx.attempts,
        },
        "Structured generation: succeeded after fallback",
      );
    }
    return { ok: true, value };
  } catch (error) {
    const message = errorMessage(error);
    const nowMs = ctx.getNow();
    recordModelRejectionIfApplicable(
      ctx.rejectedCache,
      candidate,
      error,
      nowMs,
      nowMs + ctx.rejectedModelCooldownMs,
      generationAtStart,
      ctx.openCodeScope,
    );
    ctx.attempts.push({
      provider: candidate.provider,
      model: candidate.model ?? null,
      available: true,
      error: message,
    });
    ctx.logger?.warn(
      {
        err: error,
        provider: candidate.provider,
        model: candidate.model,
        schemaName: ctx.schemaName,
      },
      "Structured generation: provider failed",
    );
    return { ok: false };
  }
}

export async function generateStructuredAgentResponseWithFallback<T>(
  options: StructuredAgentGenerationWithFallbackOptions<T>,
): Promise<T> {
  if (options.providers.length === 0) {
    throw new StructuredAgentFallbackError([]);
  }

  const getNow = options.now ?? Date.now;
  const rejectedModelCooldownMs =
    options.rejectedModelCooldownMs ?? DEFAULT_STRUCTURED_GENERATION_MODEL_REJECTION_TTL_MS;
  const openCodeScope =
    (options.rememberRejectedModels ?? false) && rejectedModelCooldownMs > 0
      ? await resolveStructuredGenerationCooldownScope(options.cwd)
      : "global";
  const ctx: CandidateExecutionContext<T> = {
    manager: options.manager,
    cwd: options.cwd,
    openCodeScope,
    prompt: options.prompt,
    schema: options.schema,
    agentConfigOverrides: options.agentConfigOverrides,
    persistSession: options.persistSession,
    maxRetries: options.maxRetries,
    schemaName: options.schemaName,
    // One shared deadline across the whole waterfall so an outage or hang does
    // not multiply the wait across every fallback candidate.
    deadline: getNow() + (options.timeoutMs ?? DEFAULT_STRUCTURED_GENERATION_TIMEOUT_MS),
    getNow,
    rejectedCache: resolveRejectedCandidateCache(
      options.manager,
      options.rememberRejectedModels ?? false,
      rejectedModelCooldownMs,
    ),
    rejectedModelCooldownMs,
    logger: options.logger,
    runStructured:
      options.runner ??
      ((input: StructuredAgentGenerationOptions<T>) => generateStructuredAgentResponse<T>(input)),
    attempts: [],
  };

  for (const candidate of options.providers) {
    const outcome = await tryStructuredCandidate(ctx, candidate);
    if (outcome.ok) {
      return outcome.value;
    }
  }

  throw new StructuredAgentFallbackError(ctx.attempts);
}
