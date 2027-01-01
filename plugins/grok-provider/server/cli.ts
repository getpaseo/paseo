import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

export const GROK_INSTALL_URL = "https://docs.grok.com/build/overview";
export const GROK_SIGN_IN_HINT =
  "Run `grok login` (or `grok login --device-code` on remote hosts).";

const VERSION_TIMEOUT_MS = 10_000;

type GrokLaunch = Pick<ProviderLaunch, "command" | "args" | "env">;

/**
 * Keeps the CLI from replacing itself while Paseo runs it. A value the user set is passed through;
 * the launch's `--no-auto-update` flag applies either way.
 */
export function grokEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  return { GROK_DISABLE_AUTOUPDATER: "1", ...env };
}

// What precedes the `agent` subcommand: a wrapper's own arguments and any global Grok flags.
function globalArgs(args: readonly string[]): string[] {
  const agent = args.indexOf("agent");
  const end = agent === -1 ? args.length : agent;
  return args.slice(0, end).filter((arg) => arg !== "--no-auto-update");
}

/** True when `launch` runs `grok` itself, so `grok update` updates what Paseo launches. */
export function isDirectGrokLaunch(launch: Pick<ProviderLaunch, "command" | "args">): boolean {
  const base = launch.command.trim().replaceAll("\\", "/").split("/").pop()?.toLowerCase() ?? "";
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/, "") === "grok" && !globalArgs(launch.args).length;
}

/** Runs a Grok subcommand the way the configured launch reaches the CLI, and returns stdout. */
export async function runGrok(
  launch: GrokLaunch,
  subcommand: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  const env = grokEnv(launch.env);
  const { stdout } = await execCommand(
    launch.command,
    [...globalArgs(launch.args), "--no-auto-update", ...subcommand],
    {
      env,
      timeout: options.timeoutMs,
      maxBuffer: 64 * 1024,
      signal: options.signal,
    },
  );
  return stdout;
}

export function parseVersion(text: string): string | undefined {
  return /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/.exec(text)?.[0];
}

/** Compares the numeric release only, so 2.1.0-alpha.1 counts as 2.1.0. */
export function isVersionAtLeast(actual: string, minimum: string): boolean {
  const [left, right] = [actual, minimum].map((version) =>
    version.split("-")[0].split(".").map(Number),
  );
  const differs = [0, 1, 2].find((index) => left[index] !== right[index]);
  return differs === undefined || left[differs] > right[differs];
}

/** The release in `grok --version`, e.g. `grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]`. */
export async function readGrokVersion(
  launch: GrokLaunch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return parseVersion(
    await runGrok(launch, ["--version"], { timeoutMs: VERSION_TIMEOUT_MS, signal }),
  );
}
