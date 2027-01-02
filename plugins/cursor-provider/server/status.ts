import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderLaunch,
  ProviderStatus,
  ProviderStatusRequest,
} from "@getpaseo/plugin/server/provider";

const VERSION_TIMEOUT_MS = 10_000;
const UNIFIED_GROK_VERSION = /\bgrok\s+2\.\S*.*\[unified\]/i;
const CURSOR_CLI_DOCS_URL = "https://docs.cursor.com/en/cli/overview";

type CursorLaunch = Pick<ProviderLaunch, "command" | "args" | "env">;

function versionArgs(args: readonly string[]): string[] {
  const acpIndex = args.indexOf("acp");
  const prefix = acpIndex === -1 ? args : args.slice(0, acpIndex);
  return [...prefix, "--version"];
}

function parseVersion(text: string): string | undefined {
  return /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/.exec(text)?.[0];
}

export function isUnifiedGrokVersion(text: string): boolean {
  return UNIFIED_GROK_VERSION.test(text);
}

export async function readCursorVersion(
  launch: CursorLaunch,
  signal?: AbortSignal,
): Promise<string> {
  const { stdout } = await execCommand(launch.command, versionArgs(launch.args), {
    env: launch.env,
    timeout: VERSION_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    signal,
  });
  return stdout.trim();
}

export function createCursorInstallation(): ProviderInstallation {
  return {
    installUrl: CURSOR_CLI_DOCS_URL,
    async inspect({ launch, signal }) {
      if (!launch?.resolved) return { status: "not_installed" };
      try {
        const output = await readCursorVersion(launch, signal);
        if (isUnifiedGrokVersion(output)) {
          return { status: "installed", version: output };
        }
        const version = parseVersion(output);
        if (!version) return { status: "installed" };
        return { status: "installed", version };
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        return { status: "installed" };
      }
    },
  };
}

export async function checkCursorStatus({
  launch,
}: ProviderStatusRequest): Promise<ProviderStatus> {
  if (!launch) {
    return {
      available: false,
      diagnostic:
        "Legacy Cursor CLI (cursor-agent) was not found. Install Cursor CLI, or use the unified Grok Build provider (grok).",
    };
  }
  let output: string;
  try {
    output = await readCursorVersion(launch);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      available: false,
      diagnostic: `Could not run legacy Cursor CLI (cursor-agent): ${message}. You can also use the unified Grok Build provider (grok).`,
    };
  }
  if (!output) {
    return {
      available: true,
      diagnostic: "Cursor CLI (legacy)",
    };
  }
  if (isUnifiedGrokVersion(output)) {
    return {
      available: true,
      diagnostic: `${output} — points at Grok Build CLI. You can use the unified Grok Build provider (grok).`,
    };
  }
  return {
    available: true,
    diagnostic: `Cursor CLI ${output}`,
  };
}
