import { createInterface } from "node:readline";
import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type {
  ProviderError,
  ProviderInspection,
  ProviderInstallationContext,
  ProviderInstallationLaunch,
  ProviderLaunch,
  ProviderStatus,
  ProviderStatusRequest,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

export const VIBE_DOCS_URL = "https://paseo.sh/docs/providers/mistral-vibe";
export const VIBE_INSTALL_URL = "https://docs.mistral.ai/mistral-vibe/introduction/install";

const MIN_VIBE_VERSION = [3, 2, 5] as const;
const MIN_VIBE_VERSION_LABEL = MIN_VIBE_VERSION.join(".");
const VERSION_TIMEOUT_MS = 5_000;
const AUTH_PROBE_TIMEOUT_MS = 10_000;

const INSTALL_HINTS =
  "Install with `curl -LsSf https://mistral.ai/vibe/install.sh | bash`, `uv tool install mistral-vibe`, or `brew install mistral-vibe` (add ~/.local/bin to PATH if uv's bin directory is missing).";
const UPGRADE_HINTS =
  "Upgrade with `uv tool upgrade mistral-vibe`, `brew upgrade mistral-vibe`, or `curl -LsSf https://mistral.ai/vibe/install.sh | bash`.";
const SIGN_IN_MESSAGE =
  "Mistral Vibe is not signed in. Run `vibe --setup` in a terminal, or configure MISTRAL_API_KEY or ~/.vibe/config.toml.";

const authStatusResultSchema = z.object({
  authenticated: z.boolean(),
  authState: z.string().optional(),
  configError: z.string().nullable().optional(),
});

const jsonRpcMessageSchema = z.object({
  id: z.union([z.number(), z.string(), z.null()]).optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

// Compares the numeric release only, so 3.2.5-rc.1 and 3.2.5rc1 count as 3.2.5.
function parseSemverTriplet(version: string): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] !== minimum[index]) return actual[index] > minimum[index];
  }
  return true;
}

/** The release `vibe-acp --version` reports, or its first line when it names no release. */
async function readVibeVersion(
  launch: Pick<ProviderInstallationLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { stdout } = await execCommand(launch.command, [...launch.args, "--version"], {
    env: launch.env,
    timeout: VERSION_TIMEOUT_MS,
    maxBuffer: 8192,
    signal,
  });
  const firstLine = stdout.trim().split("\n")[0]?.trim();
  return /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
}

interface VibeAuthStatus {
  authenticated: boolean;
  authState?: string;
  configError?: string | null;
}

async function probeVibeAuthStatus(
  launch: ProviderLaunch,
  timeoutMs: number,
): Promise<VibeAuthStatus> {
  const child = spawnProcess(launch.command, launch.args, {
    env: launch.env,
    stdio: "pipe",
  });
  if (!child.stdin || !child.stdout) {
    await terminateProcess(child);
    throw new Error("vibe-acp did not expose stdio pipes");
  }
  const stdin = child.stdin;
  const stdout = child.stdout;
  // Vibe logs to stderr; an unread pipe fills and stalls the probe.
  child.stderr?.resume();

  return new Promise<VibeAuthStatus>((resolve, reject) => {
    let settled = false;
    const reader = createInterface({ input: stdout });
    const timer = setTimeout(() => {
      finish(new Error("Timed out checking Mistral Vibe sign-in status."));
    }, timeoutMs);

    function finish(error: Error | null, result?: VibeAuthStatus): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reader.close();
      if (error) reject(error);
      else if (result) resolve(result);
    }

    child.once("error", (error) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });
    // A binary that exits during startup closes the pipe under our first write.
    stdin.on("error", (error) => {
      finish(error);
    });
    child.once("exit", (code, signal) => {
      if (!settled) {
        finish(
          new Error(
            `vibe-acp exited before reporting sign-in status (${signal ?? `code ${code}`}).`,
          ),
        );
      }
    });

    reader.on("line", (line) => {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        return;
      }
      const parsed = jsonRpcMessageSchema.safeParse(raw);
      if (!parsed.success) return;
      const message = parsed.data;
      if (message.error) {
        finish(new Error(message.error.message));
        return;
      }
      if (message.id === 1) {
        send({ id: 2, method: "_auth/status", params: {} });
        return;
      }
      if (message.id !== 2) return;
      const status = authStatusResultSchema.safeParse(message.result);
      if (!status.success) {
        finish(new Error("vibe-acp returned an unexpected _auth/status payload."));
        return;
      }
      finish(null, status.data);
    });

    function send(request: { id: number; method: string; params: object }): void {
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`);
    }

    send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  }).finally(() => terminateProcess(child));
}

export async function inspectVibeInstallation({
  launch,
  signal,
}: ProviderInstallationContext): Promise<ProviderInspection> {
  if (!launch?.resolved) return { status: "not_installed" };
  const version = await readVibeVersion(launch, signal);
  return version ? { status: "installed", version } : { status: "installed" };
}

export interface VibeStatusOptions {
  authProbeTimeoutMs?: number;
}

export async function checkVibeStatus(
  { launch }: ProviderStatusRequest,
  { authProbeTimeoutMs = AUTH_PROBE_TIMEOUT_MS }: VibeStatusOptions = {},
): Promise<ProviderStatus> {
  if (!launch) {
    return {
      available: false,
      diagnostic: `Install Mistral Vibe ${MIN_VIBE_VERSION_LABEL} or later (vibe-acp was not found on PATH or in ~/.local/bin).\n${INSTALL_HINTS}`,
    };
  }

  const version = await readVibeVersion(launch).catch(() => undefined);
  const release = version === undefined ? null : parseSemverTriplet(version);
  if (!release) {
    return {
      available: false,
      diagnostic: `Mistral Vibe CLI did not report its version. Install or upgrade to ${MIN_VIBE_VERSION_LABEL} or later.\n${UPGRADE_HINTS}`,
    };
  }
  if (!isVersionAtLeast(release, MIN_VIBE_VERSION)) {
    return {
      available: false,
      diagnostic: `Mistral Vibe ${version} is older than ${MIN_VIBE_VERSION_LABEL}. Upgrade to ${MIN_VIBE_VERSION_LABEL} or later.\n${UPGRADE_HINTS}`,
    };
  }

  try {
    const auth = await probeVibeAuthStatus(launch, authProbeTimeoutMs);
    if (auth.configError) {
      return {
        available: false,
        diagnostic: `Mistral Vibe config error: ${auth.configError}. Check ~/.vibe/config.toml or run \`vibe --setup\`.`,
      };
    }
    if (!auth.authenticated) {
      return { available: false, diagnostic: SIGN_IN_MESSAGE };
    }
    return {
      available: true,
      diagnostic:
        auth.authState === "unsupported_provider" ? "Configured with custom provider" : "Signed in",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      available: false,
      diagnostic: `Could not verify Mistral Vibe sign-in status: ${message}`,
    };
  }
}

export function mapVibeProviderError(error: ProviderError): ProviderError {
  if (error.code === "-32000") {
    return { ...error, message: SIGN_IN_MESSAGE };
  }
  return error;
}
