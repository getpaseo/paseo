import { createInterface } from "node:readline";
import type { Command } from "commander";
import { isCancel, password as passwordPrompt } from "@clack/prompts";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectToDaemon, type DaemonTarget } from "../../utils/client.js";
import type {
  CommandError,
  CommandOptions,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";

export interface ProviderLoginResult {
  provider: string;
  loggedIn: boolean;
  message: string;
}

const providerLoginSchema: OutputSchema<ProviderLoginResult> = {
  idField: "provider",
  columns: [
    { header: "PROVIDER", field: "provider" },
    { header: "LOGGED IN", field: "loggedIn" },
  ],
  renderHuman(result) {
    if (result.type === "single") return result.data.message;
    return result.data.map((entry) => entry.message).join("\n");
  },
};

export interface ProviderLoginOptions extends CommandOptions {
  host?: string;
}

/** Where the command talks to the person logging in. Prompts go to stderr, never stdout. */
export interface ProviderLoginIo {
  write(text: string): void;
  /** Reads the code from the sign-in page. Never from argv: argv is visible in `ps`. */
  readCode(prompt: string): Promise<string>;
}

export interface ProviderLoginDeps {
  connect(target: DaemonTarget): Promise<ProviderLoginClient>;
  io: ProviderLoginIo;
  now(): number;
}

type ProviderLoginClient = Pick<
  DaemonClient,
  "startProviderLogin" | "completeProviderLogin" | "cancelProviderLogin" | "close"
>;

const PASTE_COMPLETE_TIMEOUT_MS = 120_000;

function loginError(message: string): CommandError {
  return { code: "PROVIDER_LOGIN_FAILED", message };
}

/** A masked prompt in a terminal; the first line of stdin otherwise, so a script can pipe it. */
async function readCodeFromStdin(prompt: string): Promise<string> {
  if (process.stdin.isTTY) {
    const code = await passwordPrompt({ message: prompt });
    if (isCancel(code)) throw loginError("Login cancelled");
    return code;
  }
  process.stderr.write(`${prompt}\n`);
  const lines = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of lines) return line;
    return "";
  } finally {
    lines.close();
  }
}

const terminalDeps: ProviderLoginDeps = {
  connect: (target) => connectToDaemon({ target }),
  io: { write: (text) => process.stderr.write(text), readCode: readCodeFromStdin },
  now: Date.now,
};

export function runLoginCommand(
  provider: string,
  options: ProviderLoginOptions,
  _command: Command,
): Promise<SingleResult<ProviderLoginResult>> {
  return runProviderLogin(provider, options, terminalDeps);
}

export async function runProviderLogin(
  providerArg: string,
  options: ProviderLoginOptions,
  deps: ProviderLoginDeps,
): Promise<SingleResult<ProviderLoginResult>> {
  const provider = providerArg.trim().toLowerCase();
  const client = await deps.connect(options.daemonTarget);
  try {
    const start = await client.startProviderLogin(provider);
    const login = start.login;
    if (!login) throw loginError(start.error ?? `Could not start the ${provider} login`);

    deps.io.write(`Sign in to ${provider} in a browser:\n\n  ${login.url}\n\n`);
    if (login.userCode) deps.io.write(`Enter this code on that page: ${login.userCode}\n\n`);

    let result;
    if (login.flow === "paste_code") {
      let code: string;
      try {
        code = await deps.io.readCode(
          "Paste the code the sign-in page shows (leave empty if the sign-in already finished):",
        );
      } catch (error) {
        await client.cancelProviderLogin(login.id).catch(() => undefined);
        throw error;
      }
      result = await client.completeProviderLogin(login.id, {
        code,
        timeout: PASTE_COMPLETE_TIMEOUT_MS,
      });
    } else {
      deps.io.write("Waiting for the sign-in to finish…\n");
      result = await client.completeProviderLogin(login.id, {
        timeout: Math.max(Date.parse(login.expiresAt) - deps.now(), 0) + 15_000,
      });
    }
    if (!result.loggedIn) throw loginError(result.error ?? `${provider} is still not logged in`);
    return {
      type: "single",
      data: { provider, loggedIn: true, message: `${provider} is logged in on this host.` },
      schema: providerLoginSchema,
    };
  } finally {
    await client.close();
  }
}
