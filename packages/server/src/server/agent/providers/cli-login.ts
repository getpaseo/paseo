import { stripVTControlCharacters } from "node:util";
import {
  AuthenticationError,
  type AuthenticationSource,
  type AuthFlowContext,
  type AuthStatus,
} from "@getpaseo/plugin/server/authentication";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { spawnProcess } from "../../../utils/spawn.js";

export interface CliLogin {
  args: readonly string[];
  prompt: string;
  deviceCode?(text: string): string | undefined;
  signInUrl?(text: string): string | undefined;
  status?: { args: string[]; connected(stdout: string, stderr: string): boolean };
  logout?: string[];
  envKeys?: string[];
  disconnectGuidance?: string;
}

const missing = new AuthenticationError(
  "Provider command unavailable. Check the installation on the host.",
);
const failed = new AuthenticationError("Sign-in failed. Check the code and start again.");

// Never forward command output or spawn errors. Either stream can echo a URL or pasted code.
async function run(
  launch: ProviderLaunch,
  args: readonly string[],
  signal: AbortSignal,
  login?: {
    definition: CliLogin;
    flow: AuthFlowContext;
  },
) {
  signal.throwIfAborted();
  const child = spawnProcess(launch.command, [...launch.args, ...args], {
    env: launch.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin?.on("error", () => {}); // The browser can finish before the paste arrives.
  let stdout = "";
  let stderr = "";
  let prompted = false;
  let failure: AuthenticationError | undefined;
  const stop = () => {
    child.kill("SIGKILL");
  };
  const timeout = () => {
    failure = new AuthenticationError("The provider command timed out. Start again.");
    stop();
  };
  const timer = setTimeout(timeout, login ? 30_000 : 10_000);
  let codeTimer: ReturnType<typeof setTimeout> | undefined;
  function submitCode(value: string) {
    if (child.exitCode !== null || signal.aborted) return;
    codeTimer = setTimeout(timeout, 60_000);
    child.stdin?.end(value + "\n");
  }
  signal.addEventListener("abort", stop, { once: true });
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => {
      failure = missing;
    });
    child.once("close", resolve);
  });
  async function publishPrompt() {
    if (!login || prompted) return;
    const { definition, flow } = login;
    const text = stripVTControlCharacters(stdout + "\n" + stderr);
    const index = text.toLowerCase().indexOf(definition.prompt.toLowerCase());
    if (index < 0) return;
    const before = text.slice(0, index);
    const url = definition.signInUrl?.(before) ?? /https:\/\/[^\s"'<>]+/.exec(before)?.[0];
    if (!url) return;
    const code = definition.deviceCode?.(text.slice(index));
    if (definition.deviceCode && !code) return;
    prompted = true;
    clearTimeout(timer);
    const link = { type: "open_url" as const, label: "Open sign-in page", url };
    if (code) {
      flow.publish({
        message: "Complete sign-in in your browser.",
        actions: [
          link,
          { type: "show_code", code, instruction: "Enter this code on the sign-in page." },
        ],
      });
      return;
    }
    const value = (
      await flow.requestInput({
        message: "Sign in and paste the authorization code here.",
        actions: [link],
        input: { label: "Authorization code", secret: true },
      })
    ).trim();
    if (!value || /[\r\n]/.test(value)) throw failed;
    submitCode(value);
  }
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8").on("data", (chunk: string) => {
      if (prompted) return;
      if (stream === child.stdout) stdout = (stdout + chunk).slice(-16384);
      else stderr = (stderr + chunk).slice(-16384);
      if (login)
        void publishPrompt().catch(() => {
          failure = failed;
          stop();
        });
    });
  }
  try {
    const exit = await closed;
    signal.throwIfAborted();
    if (failure) throw failure;
    if (login && (!prompted || exit !== 0)) throw failed;
    return { exit, stdout, stderr };
  } finally {
    clearTimeout(timer);
    clearTimeout(codeTimer);
    signal.removeEventListener("abort", stop);
  }
}

export function createCliLoginSource(
  id: string,
  label: string,
  definition: CliLogin,
  resolve: () => Promise<ProviderLaunch | undefined>,
  onSignedIn?: () => void,
): AuthenticationSource {
  let confirmed = false;
  async function command() {
    const launch = await resolve();
    if (!launch) throw missing;
    return launch;
  }
  async function status(launch: ProviderLaunch, signal: AbortSignal): Promise<AuthStatus> {
    const envKey = definition.envKeys?.find((key) => launch.env[key]);
    if (envKey) return { status: "connected", via: "env_override", envKey };
    if (!definition.status)
      return confirmed
        ? { status: "connected", via: "login" }
        : { status: "error", message: "This CLI cannot report its current sign-in status." };
    const { exit, stdout, stderr } = await run(launch, definition.status.args, signal);
    return exit === 0 && definition.status.connected(stdout, stderr)
      ? { status: "connected", via: "login" }
      : { status: "sign_in_required", reason: "missing" };
  }
  return {
    id,
    label,
    methods: [{ id: "login", label: "Sign in" }],
    async status({ signal }) {
      try {
        return await status(await command(), signal);
      } catch (error) {
        return error === missing
          ? { status: "unavailable", message: missing.message }
          : { status: "error", message: "Unable to check sign-in on the host." };
      }
    },
    async authenticate(_method, flow) {
      const launch = await command();
      await run(launch, definition.args, flow.signal, { definition, flow });
      // These CLIs save their own credentials before exiting. Commit the verified result.
      await flow.commit(async () => {
        if (definition.status && (await status(launch, flow.signal)).status !== "connected")
          throw failed;
        confirmed = true;
      });
      onSignedIn?.();
    },
    async disconnect({ signal }) {
      if (!definition.logout)
        throw new AuthenticationError(
          definition.disconnectGuidance ?? "Sign out using the provider CLI on the host.",
        );
      if ((await run(await command(), definition.logout, signal)).exit !== 0)
        throw new AuthenticationError("Sign-out failed. Check the provider CLI on the host.");
    },
  };
}
