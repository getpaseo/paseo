/**
 * How Paseo drives a provider CLI's own login. The daemon runs the login command with pipes, no
 * terminal, reads the sign-in prompt from its output, and confirms the result with the CLI's
 * status command.
 */
export interface ProviderLoginPrompt {
  /** Where the user signs in. */
  url: string;
  /** The code a device-code login shows; the user enters it on the sign-in page. */
  userCode?: string;
}

export interface ProviderLoginStatusOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface ProviderLoginDefinition {
  /**
   * `paste_code`: the sign-in page shows a code the user pastes back into the command's stdin.
   * `device_code`: the user enters `userCode` on the sign-in page; the command exits on its own.
   */
  flow: "paste_code" | "device_code";
  /** Arguments after the provider's configured command. */
  loginArgs: string[];
  /** Omit when the login command itself reports the final result. */
  statusArgs?: string[];
  /** The prompt once the command's output so far contains it, else null. */
  parsePrompt(output: string): ProviderLoginPrompt | null;
  isLoggedIn(status: ProviderLoginStatusOutput): boolean;
}

// OSC sequences (OSC 8 hyperlinks wrap the sign-in URL) end in BEL or ST; CSI covers colors.
// eslint-disable-next-line no-control-regex
const OSC_SEQUENCE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// eslint-disable-next-line no-control-regex
const CSI_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]/g;

/** Terminal output as plain text: hyperlink and color escapes removed. */
export function stripTerminalEscapes(text: string): string {
  return text.replace(OSC_SEQUENCE, "").replace(CSI_SEQUENCE, "");
}

// eslint-disable-next-line no-control-regex
const HTTPS_URL = /https:\/\/[^\s"'<>\u0007\u001b]+/;

function firstHttpsUrl(text: string): string | null {
  return HTTPS_URL.exec(text)?.[0] ?? null;
}

/**
 * Claude Code 2.1: `claude auth login` prints `Opening browser to sign in…`, then
 * `If the browser didn't open, visit: <url>` and `Paste code here if prompted >`, and reads one
 * line from stdin. The prompt is complete once the paste line is out, so a URL still being
 * written is never returned.
 */
export const CLAUDE_LOGIN: ProviderLoginDefinition = {
  flow: "paste_code",
  loginArgs: ["auth", "login"],
  statusArgs: ["auth", "status", "--json"],
  parsePrompt(output) {
    const text = stripTerminalEscapes(output);
    if (!/paste code/i.test(text)) return null;
    const visit = /visit:\s*(https:\/\/\S+)/i.exec(text)?.[1] ?? firstHttpsUrl(text);
    return visit ? { url: visit } : null;
  },
  isLoggedIn({ stdout }) {
    try {
      const status: unknown = JSON.parse(stdout);
      return (
        typeof status === "object" &&
        status !== null &&
        (status as { loggedIn?: unknown }).loggedIn === true
      );
    } catch {
      return false;
    }
  },
};

const DEVICE_USER_CODE = /^[A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+$/i;

/**
 * Codex 0.170: `codex login --device-auth` prints the sign-in link and a one-time code on the
 * lines after `Open this link…` and `Enter this one-time code…`, then waits until the browser
 * sign-in finishes. `codex login status` exits 0 and prints `Logged in using …` when logged in.
 */
export const CODEX_LOGIN: ProviderLoginDefinition = {
  flow: "device_code",
  loginArgs: ["login", "--device-auth"],
  statusArgs: ["login", "status"],
  parsePrompt(output) {
    const lines = stripTerminalEscapes(output)
      .split(/\r?\n/)
      .map((line) => line.trim());
    const codeLabel = lines.findIndex((line) => /one-time code/i.test(line));
    if (codeLabel < 0) return null;
    const userCode = lines.slice(codeLabel + 1).find((line) => DEVICE_USER_CODE.test(line));
    const url = firstHttpsUrl(lines.slice(0, codeLabel).join("\n"));
    return url && userCode ? { url, userCode } : null;
  },
  isLoggedIn({ exitCode, stdout, stderr }) {
    return exitCode === 0 && /\blogged in using\b/i.test(`${stdout}\n${stderr}`);
  },
};

export const ANTIGRAVITY_LOGIN: ProviderLoginDefinition = {
  flow: "paste_code",
  loginArgs: ["--login"],
  parsePrompt(output) {
    const text = stripTerminalEscapes(output);
    if (!/then paste the authorization code/i.test(text)) return null;
    const url = firstHttpsUrl(text);
    return url ? { url } : null;
  },
  isLoggedIn({ exitCode }) {
    return exitCode === 0;
  },
};
