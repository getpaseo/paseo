import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AccountInfo,
  FastModeDisabledReason,
  Query,
  SDKControlInitializeResponse,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { raceProviderRefreshAbort } from "../../provider-refresh-deadline.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { terminateWithTreeKill } from "../../../../utils/tree-kill.js";
import { type ClaudeEffortLevel, isClaudeEffortLevel } from "./model-manifest.js";
import {
  MAX_CLAUDE_STDERR_CHARS,
  claudeQuery,
  loadClaudeQuery,
  type ClaudeQueryInput,
  type ClaudeQueryContext,
} from "./query.js";

// Long enough for Bedrock/Vertex initialize handshakes (~2-3s) without slowing fast first-party probes (~80-220ms).
export const CLAUDE_DISCOVERY_WAIT_MS = 10_000;
// Long enough for the CLI to finish an OAuth token refresh it started before the wait ended.
const DISCOVERY_EXIT_GRACE_MS = 60_000;
const DISCOVERY_CWD_PREFIX = "paseo-claude-model-discovery-";

export type ClaudeApiProvider = NonNullable<AccountInfo["apiProvider"]>;

export interface DiscoveredClaudeModel {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  /** Untyped runtime field emitted by Claude Code for previous-release overflow rows. */
  overflow?: boolean;
  supportsEffort?: boolean;
  supportedEffortLevels?: readonly ClaudeEffortLevel[];
  supportsAdaptiveThinking?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
  /** Untyped runtime field emitted by Claude Code indicating whether thinking can be disabled. */
  supportsThinkingOff?: boolean;
}

export interface ClaudeDiscoveryResult {
  models: DiscoveredClaudeModel[];
  claudeCodeVersion?: string;
  apiProvider?: ClaudeApiProvider | string;
  fastModeDisabledReason?: FastModeDisabledReason | string;
}

export interface ClaudeModelDiscoveryOptions {
  resolveBinary: () => Promise<string>;
  runtimeSettings?: ProviderRuntimeSettings;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

type OpenDiscoveryQuery = (
  input: ClaudeQueryInput,
  context: ClaudeQueryContext,
) => {
  initializationResult: () => Promise<
    Partial<SDKControlInitializeResponse> & Record<string, unknown>
  >;
  close: Query["close"];
};

type DiscoveryQuery = ReturnType<OpenDiscoveryQuery>;

// Discovery processes left to exit on their own after their caller stopped waiting.
const exitingDiscoveries = new Map<ChildProcess, () => Promise<void>>();

/**
 * Validate and extract the catalog metadata from Claude Code's `initializationResult()` payload.
 * Untyped runtime fields (`overflow`, `supportsThinkingOff`) are read defensively at this boundary.
 */
export function parseClaudeInitializationResult(raw: unknown): ClaudeDiscoveryResult {
  if (!isRecord(raw)) {
    return { models: [] };
  }

  const models: DiscoveredClaudeModel[] = [];
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      const parsed = parseDiscoveredModelRow(entry);
      if (parsed) {
        models.push(parsed);
      }
    }
  }

  const claudeCodeVersion = readTrimmedString(raw.claude_code_version);
  const apiProvider = isRecord(raw.account)
    ? readTrimmedString(raw.account.apiProvider)
    : undefined;
  const fastModeDisabledReason = readTrimmedString(raw.fast_mode_disabled_reason);

  return {
    models,
    ...(claudeCodeVersion !== undefined ? { claudeCodeVersion } : {}),
    ...(apiProvider !== undefined ? { apiProvider } : {}),
    ...(fastModeDisabledReason !== undefined ? { fastModeDisabledReason } : {}),
  };
}

function parseDiscoveredModelRow(raw: unknown): DiscoveredClaudeModel | null {
  if (!isRecord(raw)) {
    return null;
  }
  const value = readTrimmedString(raw.value);
  if (!value) {
    return null;
  }

  const resolvedModel = readTrimmedString(raw.resolvedModel);
  const displayName = typeof raw.displayName === "string" ? raw.displayName.trim() : "";
  const description = typeof raw.description === "string" ? raw.description.trim() : "";

  const row: DiscoveredClaudeModel = {
    value,
    ...(resolvedModel !== undefined ? { resolvedModel } : {}),
    displayName,
    description,
  };

  if (typeof raw.overflow === "boolean") {
    row.overflow = raw.overflow;
  }
  if (typeof raw.supportsEffort === "boolean") {
    row.supportsEffort = raw.supportsEffort;
  }
  if (Array.isArray(raw.supportedEffortLevels)) {
    const levels = raw.supportedEffortLevels.filter(isClaudeEffortLevel);
    if (levels.length > 0) {
      row.supportedEffortLevels = levels;
    }
  }
  if (typeof raw.supportsAdaptiveThinking === "boolean") {
    row.supportsAdaptiveThinking = raw.supportsAdaptiveThinking;
  }
  if (typeof raw.supportsFastMode === "boolean") {
    row.supportsFastMode = raw.supportsFastMode;
  }
  if (typeof raw.supportsAutoMode === "boolean") {
    row.supportsAutoMode = raw.supportsAutoMode;
  }
  if (typeof raw.supportsThinkingOff === "boolean") {
    row.supportsThinkingOff = raw.supportsThinkingOff;
  }

  return row;
}

// One initialize handshake returns the model list, Claude Code version, account apiProvider,
// and fast-mode availability without spawning a separate `claude --version` process.
// This process never receives a prompt and must not persist a session or launch user MCP servers/hooks.
export async function discoverClaudeModels(
  options: ClaudeModelDiscoveryOptions,
  openQuery: OpenDiscoveryQuery = claudeQuery,
): Promise<ClaudeDiscoveryResult> {
  const waitController = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, waitController.signal])
    : waitController.signal;
  const timer = setTimeout(
    () => waitController.abort(new Error("Claude model discovery timed out")),
    CLAUDE_DISCOVERY_WAIT_MS,
  );
  let endInput!: () => void;
  const ended = new Promise<void>((resolve) => {
    endInput = resolve;
  });
  const input: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          await ended;
          return { done: true, value: undefined };
        },
      };
    },
  };
  let query: DiscoveryQuery | undefined;
  let child: ChildProcess | undefined;
  let discoveryCwd: string | undefined;
  let stderr = "";
  let settled = false;
  try {
    signal.throwIfAborted();
    const binary = await raceProviderRefreshAbort(signal, options.resolveBinary());
    signal.throwIfAborted();
    // Run discovery in a private temporary directory so Claude Code's startup
    // environment scrubbing does not create files such as a 0-byte package.json in homedir.
    discoveryCwd = await mkdtemp(path.join(os.tmpdir(), DISCOVERY_CWD_PREFIX));
    const queryFactory = await loadClaudeQuery();
    signal.throwIfAborted();
    query = openQuery(
      {
        prompt: input,
        options: {
          pathToClaudeCodeExecutable: binary,
          cwd: discoveryCwd,
          // Safe mode skips user, plugin, and enterprise managed MCP servers without
          // --strict-mcp-config, which Claude Code refuses when managed-mcp.json exists.
          env: { ...options.env, CLAUDE_CODE_SAFE_MODE: "1" },
          persistSession: false,
          tools: [],
          settingSources: ["user"],
          settings: { disableAllHooks: true },
          stderr: (chunk) => {
            if (settled) return;
            stderr = (stderr + chunk).slice(-MAX_CLAUDE_STDERR_CHARS);
          },
          // No abortController: the SDK kills the process when it aborts, and the end of
          // the wait must not.
        },
      },
      {
        queryFactory,
        runtimeSettings: options.runtimeSettings,
        // Discovery belongs to no session, so it has no wrap; force safe mode over provider overrides.
        launchEnv: { CLAUDE_CODE_SAFE_MODE: "1" },
        wrap: undefined,
        onChildProcess: (process) => {
          child = process;
        },
      },
    );
    const rawInit = await raceProviderRefreshAbort(signal, query.initializationResult());
    return parseClaudeInitializationResult(rawInit);
  } catch (error) {
    const trimmedStderr = stderr.trim();
    if (trimmedStderr && error instanceof Error && !options.signal?.aborted) {
      Object.assign(error, { stderr: trimmedStderr });
    }
    throw error;
  } finally {
    settled = true;
    stderr = "";
    clearTimeout(timer);
    endInput();
    if (query && child && discoveryCwd && !hasExited(child)) {
      // The CLI may be refreshing an expired OAuth token, even after it has answered.
      // Claude Code rotates the refresh token before saving the new pair, so killing it now
      // leaves a revoked token on disk and logs the user out (#9314). With its input ended
      // it exits once that work is done; the grace period and daemon shutdown bound the wait.
      letDiscoveryExit(query, child, discoveryCwd);
    } else {
      await retireDiscovery(query, child, discoveryCwd);
    }
  }
}

/** Kills discovery processes still exiting after their wait ended. Called on daemon shutdown. */
export async function killExitingClaudeModelDiscoveries(): Promise<void> {
  await Promise.all(Array.from(exitingDiscoveries.values(), (kill) => kill()));
}

function letDiscoveryExit(query: DiscoveryQuery, child: ChildProcess, discoveryCwd: string): void {
  let retiring: Promise<void> | undefined;

  function disarm(): void {
    clearTimeout(graceTimer);
    child.off("exit", onExit);
  }

  function trackRetirement(work: Promise<void>): Promise<void> {
    retiring = work.finally(() => {
      exitingDiscoveries.delete(child);
    });
    return retiring;
  }

  function onExit(): void {
    if (retiring) return;
    disarm();
    try {
      query.close();
    } finally {
      void trackRetirement(removeDiscoveryCwd(discoveryCwd));
    }
  }

  function kill(): Promise<void> {
    if (retiring) return retiring;
    disarm();
    return trackRetirement(retireDiscovery(query, child, discoveryCwd));
  }

  const graceTimer = setTimeout(() => {
    void kill().catch(() => {});
  }, DISCOVERY_EXIT_GRACE_MS);
  graceTimer.unref();
  child.once("exit", onExit);
  exitingDiscoveries.set(child, kill);
}

async function retireDiscovery(
  query: DiscoveryQuery | undefined,
  child: ChildProcess | undefined,
  discoveryCwd: string | undefined,
): Promise<void> {
  try {
    query?.close();
  } finally {
    try {
      if (child) {
        await terminateWithTreeKill(child, { gracefulTimeoutMs: 200, forceTimeoutMs: 200 });
      }
    } finally {
      await removeDiscoveryCwd(discoveryCwd);
    }
  }
}

async function removeDiscoveryCwd(discoveryCwd: string | undefined): Promise<void> {
  if (!discoveryCwd) return;
  try {
    await rm(discoveryCwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Best-effort cleanup after child exit; do not mask discovery results or block shutdown.
  }
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
