import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Page } from "../fixtures";
import { openSettings } from "./app";
import { startIsolatedHostDaemon, type IsolatedHostDaemon } from "./isolated-host-daemon";
import { openSettingsHost, openSettingsHostSection, seedSavedSettingsHosts } from "./settings";

export const SIGN_IN_URL = "https://claude.example/oauth/authorize?code=true&state=e2e";
export const GOOD_CODE = "e2e-good-code";

/**
 * A stand-in for the `claude` CLI: `--version`, `auth login` and `auth status --json`. The login
 * prints what the real one prints, reads one line and accepts only GOOD_CODE. It writes nothing
 * outside its own directory and never reaches the network.
 */
function fakeClaudeSource(stateFile: string): string {
  return `#!${process.execPath}
const fs = require("node:fs");
const state = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2).join(" ");
if (args === "--version") {
  console.log("2.1.0 (Claude Code)");
} else if (args === "auth status --json") {
  console.log(JSON.stringify({ loggedIn: fs.existsSync(state), authMethod: "claude.ai" }));
} else if (args === "auth login") {
  process.stdout.write("Opening browser to sign in…\\n");
  process.stdout.write("If the browser didn't open, visit: ${SIGN_IN_URL}\\n");
  process.stdout.write("Paste code here if prompted > ");
  let input = "";
  process.stdin.on("data", (chunk) => {
    input += chunk;
    if (!input.includes("\\n")) return;
    if (input.trim() === ${JSON.stringify(GOOD_CODE)}) {
      fs.writeFileSync(state, "ok");
      console.log("Login successful.");
      process.exit(0);
    }
    console.error("OAuth error: Invalid code");
    process.exit(1);
  });
} else {
  console.error("fake claude: unsupported arguments: " + args);
  process.exit(2);
}
`;
}

export interface FakeClaudeHost {
  daemon: IsolatedHostDaemon;
  close(): Promise<void>;
}

/** A host of its own whose `claude` is the fake above, with a config dir of its own. */
export async function startFakeClaudeHost(): Promise<FakeClaudeHost> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-e2e-provider-login-"));
  const claude = path.join(directory, "claude");
  const configDir = path.join(directory, "claude-config");
  await mkdir(configDir);
  await writeFile(claude, fakeClaudeSource(path.join(directory, "logged-in")), { mode: 0o700 });
  const daemon = await startIsolatedHostDaemon(randomUUID(), {
    config: { agents: { providers: { claude: { command: { mode: "replace", argv: [claude] } } } } },
    environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
  });
  return {
    daemon,
    async close() {
      try {
        await daemon.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

export async function openClaudeProviderDetail(page: Page, daemon: IsolatedHostDaemon) {
  await seedSavedSettingsHosts(page, [
    { serverId: daemon.serverId, label: "Login host", endpoint: `127.0.0.1:${daemon.port}` },
  ]);
  await page.reload();
  await openSettings(page);
  await openSettingsHost(page, daemon.serverId);
  await openSettingsHostSection(page, daemon.serverId, "providers");
  await page.getByRole("button", { name: "Claude provider details", exact: true }).click();
  await expect(page.getByTestId("provider-installation-version")).toContainText("2.1.0");
}

/** Opens the login sheet from Settings and waits for the host's sign-in link. */
export async function openLoginSheet(page: Page) {
  await page.getByTestId("provider-login-open-sheet").click();
  const sheet = page.getByTestId("provider-login-sheet");
  await expect(sheet.getByTestId("provider-login-url")).toHaveText(SIGN_IN_URL);
  await expect(sheet.getByTestId("provider-login-open")).toBeEnabled();
  await expect(sheet.getByTestId("provider-login-submit")).toBeDisabled();
  return sheet;
}

export async function submitCode(page: Page, code: string) {
  const sheet = page.getByTestId("provider-login-sheet");
  await sheet.getByTestId("provider-login-code").fill(code);
  await sheet.getByTestId("provider-login-submit").click();
}
