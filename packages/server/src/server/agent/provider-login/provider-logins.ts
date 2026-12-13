import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { Logger } from "pino";
import type { ProviderLogin } from "@getpaseo/protocol/messages";
import { execCommand, spawnProcess } from "../../../utils/spawn.js";
import type { AgentClient, AgentClientLoginCommand, AgentProvider } from "../agent-sdk-types.js";
import { stripTerminalEscapes, type ProviderLoginStatusOutput } from "./login-definitions.js";

const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 30_000;
const DEFAULT_STATUS_TIMEOUT_MS = 15_000;
const DEFAULT_CODE_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 2_000;
/** Characters of login output kept for error messages. */
const OUTPUT_LIMIT = 16 * 1024;
const ERROR_OUTPUT_TAIL = 600;

export interface ProviderLoginsOptions {
  logger: Logger;
  /** The current client for a configured provider, or null when the provider is unknown. */
  resolveClient(provider: AgentProvider): AgentClient | null;
  /** How long a login may run before the daemon stops it. */
  loginTimeoutMs?: number;
  /** How long the login command may take to print its sign-in prompt. */
  promptTimeoutMs?: number;
  statusTimeoutMs?: number;
  /** How long a paste-code login may run after it gets the code before the daemon stops it. */
  codeTimeoutMs?: number;
  now?: () => number;
}

export interface ProviderLoginResult {
  loggedIn: boolean;
  error: string | null;
}

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface RunningLogin {
  id: string;
  provider: AgentProvider;
  ownerId: string;
  command: AgentClientLoginCommand;
  child: ChildProcess;
  output: string;
  exited: Promise<Exit>;
  exit: Exit | null;
  /** Why the daemon stopped the login, once it has. */
  stopReason: string | null;
  /** The command did not exit within the code timeout after it got the code. */
  codeTimedOut: boolean;
  completing: boolean;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Runs provider logins on the host: at most one per provider, each owned by the client session
 * that started it. A login ends when it completes, is canceled, times out, its owner's session
 * ends, or the daemon stops; the daemon kills the command in every case but completion.
 *
 * The pasted code goes to the command's stdin only. It is never logged, kept, or put on argv, and
 * it is redacted from command output before that output reaches an error message.
 */
export class ProviderLogins {
  private readonly logger: Logger;
  private readonly resolveClient: ProviderLoginsOptions["resolveClient"];
  private readonly loginTimeoutMs: number;
  private readonly promptTimeoutMs: number;
  private readonly statusTimeoutMs: number;
  private readonly codeTimeoutMs: number;
  private readonly now: () => number;
  private readonly logins = new Map<string, RunningLogin>();
  private readonly loggedInListeners = new Set<(provider: AgentProvider) => void>();

  constructor(options: ProviderLoginsOptions) {
    this.logger = options.logger;
    this.resolveClient = options.resolveClient;
    this.loginTimeoutMs = options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
    this.statusTimeoutMs = options.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
    this.codeTimeoutMs = options.codeTimeoutMs ?? DEFAULT_CODE_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Starts the provider's login command and resolves with its sign-in prompt. A login already
   * running for the provider is stopped first: the newest request is the one a user is looking at.
   */
  async start(provider: AgentProvider, ownerId: string): Promise<ProviderLogin> {
    const client = this.resolveClient(provider);
    if (!client) throw new Error(`Provider ${provider} is not configured`);
    if (!client.login) throw new Error(`Paseo cannot log in to ${provider}`);
    const command = await client.login.resolve();
    if (!command) throw new Error(`${provider} is not installed on this host`);

    for (const running of this.logins.values()) {
      if (running.provider === provider) this.stop(running, "A newer login replaced this one");
    }

    const login = this.spawn(provider, ownerId, command);
    this.logger.info({ provider, loginId: login.id }, "Provider login started");
    try {
      const prompt = await this.waitForPrompt(login);
      // The person sees the link already; a failure only needs what the command says after it.
      login.output = "";
      this.logger.debug({ provider, loginId: login.id }, "Provider login prompt");
      return {
        id: login.id,
        provider,
        flow: command.definition.flow,
        url: prompt.url,
        ...(prompt.userCode ? { userCode: prompt.userCode } : {}),
        expiresAt: new Date(this.now() + this.loginTimeoutMs).toISOString(),
      };
    } catch (error) {
      this.stop(login, "The login did not start");
      throw error;
    }
  }

  /** Calls `listener` with the provider each time a login succeeds. Returns the unsubscribe. */
  onLoggedIn(listener: (provider: AgentProvider) => void): () => void {
    this.loggedInListeners.add(listener);
    return () => this.loggedInListeners.delete(listener);
  }

  /**
   * Sends `code` to a paste-code login, or waits for a device-code login, until the command exits;
   * then asks the provider's status command whether the host is logged in. A paste-code login gets
   * the code timeout to exit after this call, not the whole login timeout: past that the command
   * is stuck, and the person is waiting on it.
   */
  async complete(loginId: string, ownerId: string, code?: string): Promise<ProviderLoginResult> {
    const login = this.ownedLogin(loginId, ownerId);
    if (!login) return { loggedIn: false, error: "This login is no longer running. Start again." };
    if (login.completing) return { loggedIn: false, error: "This login is already completing." };
    login.completing = true;
    const trimmed = code?.trim() ?? "";
    if (trimmed && login.command.definition.flow === "paste_code" && !login.exit) {
      login.child.stdin?.write(`${trimmed}\n`);
    }
    const exit =
      login.command.definition.flow === "paste_code"
        ? await this.waitAfterCode(login)
        : await login.exited;
    this.forget(login);
    // A stuck command may still have saved the login before it hung; the status says.
    if (login.stopReason && !login.codeTimedOut)
      return { loggedIn: false, error: login.stopReason };

    const status = login.command.definition.statusArgs
      ? await this.readStatus(login.command, login.command.definition.statusArgs)
      : { exitCode: exit.code, stdout: "", stderr: "" };
    const loggedIn = login.command.definition.isLoggedIn(status);
    this.logger.info(
      { provider: login.provider, loginId, exitCode: exit.code, loggedIn },
      "Provider login finished",
    );
    if (loggedIn) {
      this.announceLoggedIn(login.provider);
      return { loggedIn, error: null };
    }
    const tail = redact(lastLines(login.output), trimmed);
    if (login.stopReason) {
      return { loggedIn: false, error: tail ? `${login.stopReason}\n\n${tail}` : login.stopReason };
    }
    const reason =
      exit.code === 0
        ? `${login.provider} still reports no login.`
        : `The login command exited with ${describeExit(exit)}.`;
    return { loggedIn: false, error: tail ? `${reason}\n\n${tail}` : reason };
  }

  /** Waits for the command to exit, stopping it once the code timeout passes. */
  private async waitAfterCode(login: RunningLogin): Promise<Exit> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.codeTimeoutMs);
    });
    const exit = await Promise.race([login.exited, timedOut]);
    clearTimeout(timer);
    if (exit) return exit;
    if (!login.stopReason && !login.exit) {
      login.codeTimedOut = true;
      const seconds = Math.round(this.codeTimeoutMs / 1000);
      this.stop(
        login,
        `The login command did not finish within ${seconds} seconds of getting the code, so Paseo stopped it. Start again.`,
      );
    }
    return login.exited;
  }

  private announceLoggedIn(provider: AgentProvider): void {
    for (const listener of this.loggedInListeners) {
      try {
        listener(provider);
      } catch (error) {
        this.logger.warn({ err: error, provider }, "Provider login listener failed");
      }
    }
  }

  /** Stops a running login. False when this owner has no running login with this id. */
  cancel(loginId: string, ownerId: string): boolean {
    const login = this.ownedLogin(loginId, ownerId);
    if (!login) return false;
    this.stop(login, "The login was canceled");
    return true;
  }

  /** Stops the logins a client session started, when that session ends. */
  cancelOwnedBy(ownerId: string): void {
    for (const login of this.logins.values()) {
      if (login.ownerId === ownerId) this.stop(login, "The client that started this login left");
    }
  }

  /** Stops every login, when the daemon stops. */
  close(): void {
    for (const login of this.logins.values()) this.stop(login, "The daemon is stopping");
    this.loggedInListeners.clear();
  }

  private spawn(
    provider: AgentProvider,
    ownerId: string,
    command: AgentClientLoginCommand,
  ): RunningLogin {
    const child = spawnProcess(
      command.command,
      [...command.args, ...command.definition.loginArgs],
      {
        ...command.env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const exited = new Promise<Exit>((resolve) => {
      child.once("error", (error) => {
        login.output = appendOutput(login.output, `${error.message}\n`);
        resolve({ code: null, signal: null });
      });
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const login: RunningLogin = {
      id: randomUUID(),
      provider,
      ownerId,
      command,
      child,
      output: "",
      exited,
      exit: null,
      stopReason: null,
      codeTimedOut: false,
      completing: false,
      timer: setTimeout(
        () => this.stop(login, "The login timed out. Start again."),
        this.loginTimeoutMs,
      ),
    };
    login.timer.unref?.();
    // An exited login stays until it is completed, canceled or times out: the command can finish
    // on its own, as when the user signs in through a browser on the host itself.
    void exited.then((exit) => {
      login.exit = exit;
      return exit;
    });
    // Without a listener a write after exit (EPIPE) would be an uncaught error.
    child.stdin?.on("error", () => undefined);
    const collect = (chunk: Buffer | string) => {
      login.output = appendOutput(login.output, chunk.toString());
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    this.logins.set(login.id, login);
    return login;
  }

  private waitForPrompt(login: RunningLogin) {
    const definition = login.command.definition;
    return new Promise<NonNullable<ReturnType<typeof definition.parsePrompt>>>(
      (resolve, reject) => {
        let settled = false;
        const finish = (outcome: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          login.child.stdout?.off("data", check);
          login.child.stderr?.off("data", check);
          outcome();
        };
        const check = () => {
          const prompt = definition.parsePrompt(login.output);
          if (prompt) finish(() => resolve(prompt));
        };
        const timer = setTimeout(
          () =>
            finish(() =>
              reject(new Error(withOutput("The login command printed no sign-in link", login))),
            ),
          this.promptTimeoutMs,
        );
        login.child.stdout?.on("data", check);
        login.child.stderr?.on("data", check);
        void login.exited.then((exit) =>
          finish(() =>
            reject(
              new Error(
                withOutput(
                  `The login command exited with ${describeExit(exit)} before showing a sign-in link`,
                  login,
                ),
              ),
            ),
          ),
        );
        check();
      },
    );
  }

  private async readStatus(
    command: AgentClientLoginCommand,
    args: string[],
  ): Promise<ProviderLoginStatusOutput> {
    try {
      const { stdout, stderr } = await execCommand(command.command, [...command.args, ...args], {
        ...command.env,
        timeout: this.statusTimeoutMs,
      });
      return { exitCode: 0, stdout, stderr };
    } catch (error) {
      const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
      return {
        exitCode: typeof failure.code === "number" ? failure.code : null,
        stdout: typeof failure.stdout === "string" ? failure.stdout : "",
        stderr: typeof failure.stderr === "string" ? failure.stderr : "",
      };
    }
  }

  private stop(login: RunningLogin, reason: string): void {
    if (login.stopReason || login.exit) {
      this.forget(login);
      return;
    }
    login.stopReason = reason;
    clearTimeout(login.timer);
    this.logger.info(
      { provider: login.provider, loginId: login.id, reason },
      "Provider login stopped",
    );
    login.child.kill("SIGTERM");
    const force = setTimeout(() => {
      if (!login.exit) login.child.kill("SIGKILL");
    }, KILL_GRACE_MS);
    force.unref?.();
    void login.exited.then(() => clearTimeout(force));
    // A caller waiting in `complete` still holds the login and reports the reason.
    if (!login.completing) this.forget(login);
  }

  /** Only the session that started a login can complete or cancel it. */
  private ownedLogin(loginId: string, ownerId: string): RunningLogin | null {
    const login = this.logins.get(loginId);
    return login && login.ownerId === ownerId ? login : null;
  }

  private forget(login: RunningLogin): void {
    clearTimeout(login.timer);
    if (this.logins.get(login.id) === login) this.logins.delete(login.id);
  }
}

function appendOutput(output: string, text: string): string {
  const next = output + text;
  return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next;
}

function lastLines(output: string): string {
  const text = stripTerminalEscapes(output).trim();
  return text.length > ERROR_OUTPUT_TAIL ? `…${text.slice(-ERROR_OUTPUT_TAIL)}` : text;
}

function withOutput(message: string, login: RunningLogin): string {
  const tail = lastLines(login.output);
  return tail ? `${message}:\n\n${tail}` : message;
}

/** Output never repeats the pasted code, even when the CLI echoes it in an error. */
function redact(text: string, code: string): string {
  return code ? text.split(code).join("[code]") : text;
}

function describeExit(exit: Exit): string {
  if (exit.code !== null) return `code ${exit.code}`;
  if (exit.signal) return `signal ${exit.signal}`;
  return "an error";
}
