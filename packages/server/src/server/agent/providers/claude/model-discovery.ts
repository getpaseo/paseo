import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ModelInfo, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { raceProviderRefreshAbort } from "../../provider-refresh-deadline.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { terminateWithTreeKill } from "../../../../utils/tree-kill.js";
import { claudeQuery, type ClaudeQueryInput, type ClaudeQueryContext } from "./query.js";

const DISCOVERY_WAIT_MS = 5_000;
// Long enough for the CLI to finish an OAuth token refresh it started before the wait ended.
const DISCOVERY_EXIT_GRACE_MS = 60_000;
const DISCOVERY_CWD_PREFIX = "paseo-claude-model-discovery-";

interface ClaudeModelDiscoveryOptions {
  resolveBinary: () => Promise<string>;
  runtimeSettings?: ProviderRuntimeSettings;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

type OpenDiscoveryQuery = (
  input: ClaudeQueryInput,
  context: ClaudeQueryContext,
) => Pick<Query, "supportedModels" | "close">;

type DiscoveryQuery = ReturnType<OpenDiscoveryQuery>;

// Discovery processes left to exit on their own after their caller stopped waiting.
const exitingDiscoveries = new Map<ChildProcess, () => Promise<void>>();

// The curated catalog survives a failed or slow probe. This process never receives
// a prompt and must not persist a session or launch user MCP servers/hooks.
export async function discoverClaudeModels(
  options: ClaudeModelDiscoveryOptions,
  openQuery: OpenDiscoveryQuery = claudeQuery,
): Promise<ModelInfo[]> {
  const waitController = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, waitController.signal])
    : waitController.signal;
  const timer = setTimeout(
    () => waitController.abort(new Error("Claude model discovery timed out")),
    DISCOVERY_WAIT_MS,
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
  try {
    signal.throwIfAborted();
    const binary = await raceProviderRefreshAbort(signal, options.resolveBinary());
    signal.throwIfAborted();
    // Run discovery in a private temporary directory so Claude Code's startup
    // environment scrubbing does not create files such as a 0-byte package.json in homedir.
    discoveryCwd = await mkdtemp(path.join(os.tmpdir(), DISCOVERY_CWD_PREFIX));
    signal.throwIfAborted();
    query = openQuery(
      {
        prompt: input,
        options: {
          pathToClaudeCodeExecutable: binary,
          cwd: discoveryCwd,
          env: options.env,
          persistSession: false,
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: ["user"],
          settings: { disableAllHooks: true },
          // No abortController: the SDK kills the process when it aborts, and the end of
          // the wait must not.
        },
      },
      {
        runtimeSettings: options.runtimeSettings,
        // Discovery belongs to no session, so it has no session env or wrap.
        launchEnv: undefined,
        wrap: undefined,
        onChildProcess: (process) => {
          child = process;
        },
      },
    );
    return await raceProviderRefreshAbort(signal, query.supportedModels());
  } finally {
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
