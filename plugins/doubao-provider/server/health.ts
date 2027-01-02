import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderInspection,
  ProviderInstallationContext,
  ProviderInstallationLaunch,
  ProviderStatus,
  ProviderStatusRequest,
} from "@getpaseo/plugin/server/provider";

export const DOUBAO_INSTALL_URL = "https://www.npmjs.com/package/@bytedance/doubao-cli";
export const DOUBAO_STARTUP_TIMEOUT_MS = 20_000;

const VERSION_TIMEOUT_MS = 5_000;
const AUTH_STATUS_TIMEOUT_MS = 8_000;

const INSTALL_HINT =
  "Install Doubao CLI with `npm install -g @bytedance/doubao-cli` and ensure `doubao` is on PATH.";
const SIGN_IN_HINT = "Doubao CLI is not signed in. Run `doubao login` in a terminal.";

/**
 * Strips the ACP subcommand (`acp serve` / `--acp`) from launch args so wrapper commands such as
 * `node <cli-entry> acp serve` can still run `--version` and `auth status`.
 */
function cliBaseArgs(args: readonly string[]): string[] {
  if (args.length >= 2 && args[args.length - 2] === "acp" && args[args.length - 1] === "serve") {
    return args.slice(0, -2);
  }
  if (args.length >= 1 && (args[args.length - 1] === "--acp" || args[args.length - 1] === "acp")) {
    return args.slice(0, -1);
  }
  return [...args];
}

function cliEnv(env: Record<string, string>): Record<string, string> {
  return { ...env, DOUBAO_CLI_NO_UPDATE_CHECK: "1" };
}

async function readDoubaoVersion(
  launch: Pick<ProviderInstallationLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { stdout } = await execCommand(launch.command, [...cliBaseArgs(launch.args), "--version"], {
    env: cliEnv(launch.env),
    timeout: VERSION_TIMEOUT_MS,
    maxBuffer: 8192,
    signal,
  });
  return /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0];
}

export async function inspectDoubaoInstallation(
  context: ProviderInstallationContext,
): Promise<ProviderInspection> {
  if (!context.launch?.resolved) {
    return { status: "not_installed" };
  }
  try {
    const version = await readDoubaoVersion(context.launch, context.signal);
    return version ? { status: "installed", version } : { status: "installed" };
  } catch {
    context.signal.throwIfAborted();
    return { status: "installed" };
  }
}

const signedOut = /未登录|请先登录|not logged in|not signed in|please log in|please login/i;

export async function checkDoubaoStatus(request: ProviderStatusRequest): Promise<ProviderStatus> {
  if (!request.launch) {
    return { available: false, diagnostic: INSTALL_HINT };
  }
  try {
    const { stdout, stderr } = await execCommand(
      request.launch.command,
      [...cliBaseArgs(request.launch.args), "auth", "status"],
      {
        env: cliEnv(request.launch.env),
        timeout: AUTH_STATUS_TIMEOUT_MS,
        maxBuffer: 16_384,
      },
    );
    const combined = `${stdout}\n${stderr}`;
    if (signedOut.test(combined)) return { available: false, diagnostic: SIGN_IN_HINT };
    if (/^(?:登录成功(?:，账号已通过验证)?|signed in|logged in)\s*$/im.test(stdout)) {
      return { available: true, diagnostic: "Signed in" };
    }
    return { available: false, diagnostic: "Unrecognized response from `doubao auth status`." };
  } catch (error) {
    if (
      error instanceof Error &&
      "stderr" in error &&
      typeof error.stderr === "string" &&
      signedOut.test(error.stderr)
    ) {
      return { available: false, diagnostic: SIGN_IN_HINT };
    }
    return { available: false, diagnostic: "Could not run `doubao auth status`." };
  }
}
