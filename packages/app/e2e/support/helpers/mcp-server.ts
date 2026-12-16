import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { gotoAppShell, openSettings } from "./app";
import { connectDaemonClient } from "./daemon-client-loader";
import { getE2EDaemonPort, wsRoutePatternForPort } from "./daemon-port";
import { getServerId } from "./server-id";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { pluginRequirements } from "./plugin-fixture";
import { openHostSection } from "./settings";

const ARTIFACT_DIR = process.env.PASEO_MCP_ARTIFACT_DIR?.trim() || null;

interface McpServerResetClient {
  configureMcpServer(patch: {
    enabled?: boolean;
    tunnelProviderId?: string | null;
    publicUrl?: string | null;
    auth?: {
      bearerTokens?: boolean;
      oauth?: boolean;
      defaultPermissions?: string[];
    };
  }): Promise<unknown>;
  listMcpServerAccess(): Promise<{
    credentials: Array<{ id: string }>;
    approvals: Array<{ id: string }>;
  }>;
  revokeMcpServerCredential(id: string): Promise<boolean>;
  decideMcpServerApproval(input: { approvalId: string; decision: "deny" }): Promise<void>;
  connect(): Promise<void>;
  close(): Promise<void>;
}

/** Returns the MCP Server URL on the isolated E2E worker daemon. */
export function getE2EMcpUrl(): string {
  return `${getE2EDaemonOrigin()}/mcp`;
}

function getE2EDaemonOrigin(): string {
  return `http://127.0.0.1:${getE2EDaemonPort()}`;
}

/**
 * Saves a named full-page screenshot when `PASEO_MCP_ARTIFACT_DIR` is set. Settings scroll inside
 * their own container, so pass `focus` to bring a section below the fold into view first.
 */
export async function captureMcpScreenshot(
  page: Page,
  name: string,
  focus?: Locator,
): Promise<void> {
  if (!ARTIFACT_DIR) return;
  await mkdir(ARTIFACT_DIR, { recursive: true });
  if (focus) {
    // A theme switch re-renders the settings, which can detach the row mid-scroll.
    await expect(async () => {
      await focus.scrollIntoViewIfNeeded({ timeout: 1_000 });
    }).toPass();
  }
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, `${name}.png`), fullPage: true });
}

/** Saves `<name>-dark` and `<name>-light`, then leaves the page in the light scheme. */
export async function captureMcpScreenshotInBothThemes(
  page: Page,
  name: string,
  focus?: Locator,
): Promise<void> {
  if (!ARTIFACT_DIR) return;
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await captureMcpScreenshot(page, `${name}-${colorScheme}`, focus);
  }
}

/** Restores the worker daemon's MCP Server config and clears credentials before a scenario. */
export async function resetMcpServerState(options?: { enabled?: boolean }): Promise<void> {
  const client = await connectDaemonClient<McpServerResetClient>({
    clientIdPrefix: "mcp-server-reset",
  });
  try {
    await client.configureMcpServer({
      enabled: options?.enabled ?? false,
      tunnelProviderId: null,
      publicUrl: null,
      auth: { bearerTokens: true, oauth: false, defaultPermissions: [] },
    });
    const { credentials, approvals } = await client.listMcpServerAccess();
    for (const credential of credentials) {
      await client.revokeMcpServerCredential(credential.id);
    }
    for (const approval of approvals) {
      await client.decideMcpServerApproval({ approvalId: approval.id, decision: "deny" });
    }
  } finally {
    await client.close();
  }
}

/** Opens Settings -> MCP Server for the active E2E host. */
export async function openMcpServerSettings(page: Page, serverId = getServerId()): Promise<void> {
  await gotoAppShell(page);
  await openSettings(page);
  await openHostSection(page, serverId, "mcp-server");
  await expect(page.getByTestId("page-title")).toHaveText("MCP Server");
}

/** Sets a settings switch row (`mcp-server-enabled`, `mcp-server-auth-bearer`, `mcp-server-auth-sign-in`). */
export async function setSwitchRow(
  page: Page,
  rowTestId: string,
  expectedChecked: boolean,
): Promise<void> {
  const toggle = page.getByTestId(rowTestId).getByRole("switch");
  const current = await toggle.getAttribute("aria-checked");
  if (current !== String(expectedChecked)) {
    await toggle.click();
  }
  await expect(toggle).toHaveAttribute("aria-checked", String(expectedChecked));
}

/** Opens the Connect a client sheet on its list of clients. */
export async function openConnectSheet(page: Page): Promise<void> {
  await page.getByTestId("mcp-server-connect-app").click();
  await expect(page.getByTestId("mcp-server-connect")).toBeVisible();
}

/** Opens a client's setup guide in the Connect a client sheet. */
export async function openSetupGuide(page: Page, appId: string): Promise<void> {
  await openConnectSheet(page);
  await page.getByTestId(`mcp-server-connect-${appId}`).click();
}

/** Closes the open sheet with its Close button. */
export async function closeSheet(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Close", exact: true }).click();
}

/** Creates a static Bearer token via the UI modal and returns the revealed `pmcp_` secret. */
export async function createBearerToken(page: Page, name: string): Promise<string> {
  await page
    .getByTestId("mcp-server-create-token")
    .getByRole("button", { name: "Create token", exact: true })
    .click();
  await page.getByTestId("mcp-server-token-name").fill(name);
  await page.getByTestId("mcp-server-token-create").click();
  const tokenEl = page.getByTestId("mcp-server-token-value");
  await expect(tokenEl).toBeVisible();
  const token = (await tokenEl.textContent()) ?? "";
  expect(token).toMatch(/^pmcp_/);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByTestId("mcp-server-credentials")).toContainText(name);
  return token;
}

/** Selects a Default access preset while tokens are off. */
export async function selectDefaultAccess(page: Page, presetLabel: string): Promise<void> {
  await page.getByRole("button", { name: /Default access:/ }).click();
  await page.getByRole("menuitem", { name: presetLabel, exact: true }).click();
  await expect(page.getByTestId("mcp-server-default-access")).toContainText(presetLabel);
}

/** Sends `tools/list` to the MCP HTTP endpoint and returns HTTP status + tool names. */
export async function fetchMcpTools(
  mcpUrl: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; tools: string[] }> {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  if (!res.ok) return { status: res.status, tools: [] };
  const text = await res.text();
  const dataLine = text
    .split("\n")
    .find((line) => line.startsWith("data:"))
    ?.slice(5)
    .trim();
  const parsed = JSON.parse(dataLine ?? text) as {
    result?: { tools?: Array<{ name: string }> };
  };
  return {
    status: res.status,
    tools: (parsed.result?.tools ?? []).map((tool) => tool.name),
  };
}

/** Strips `features.mcpServer` from a daemon's `server_info` frame to simulate an older host. */
export async function stripMcpServerFeature(page: Page, endpoint: string): Promise<void> {
  const port = endpoint.split(":").pop();
  if (!port) {
    throw new Error(`Unexpected daemon endpoint: ${endpoint}`);
  }
  await page.routeWebSocket(wsRoutePatternForPort(port), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message !== "string") {
        browser.send(message);
        return;
      }
      const envelope = JSON.parse(message);
      if (
        envelope.message?.type === "status" &&
        envelope.message.payload?.status === "server_info" &&
        envelope.message.payload.features
      ) {
        delete envelope.message.payload.features.mcpServer;
      }
      browser.send(JSON.stringify(envelope));
    });
  });
}

export const FAKE_TUNNEL_LABEL = "E2E Tunnel";
export const SLOW_TUNNEL_LABEL = "E2E Slow Tunnel";
export const BROKEN_TUNNEL_LABEL = "E2E Broken Tunnel";
export const MISSING_TUNNEL_LABEL = "E2E Missing Tunnel";
export const FAKE_TUNNEL_ORIGIN = "https://mcp.e2e-tunnel.test";
export const BROKEN_TUNNEL_ERROR = "e2e-tunnel exited before it was ready";

export interface FakeTunnels {
  /** Lets the slow tunnel report its URL. Until then it stays connecting. */
  releaseSlowTunnel(): Promise<void>;
  /** Lets the broken tunnel open on its next attempt. Until then it fails. */
  repairBrokenTunnel(): Promise<void>;
  cleanup(): Promise<void>;
}

/**
 * Installs a directory plugin with four tunnel providers that open nothing, so the daemon runs its
 * real tunnel listener and sign-in addresses:
 * - `E2E Tunnel` reports a fixed HTTPS URL at once.
 * - `E2E Slow Tunnel` reports the same URL once the test releases it.
 * - `E2E Broken Tunnel` fails to open until the test repairs it, then reports the same URL.
 * - `E2E Missing Tunnel` cannot run on this host.
 */
export async function installFakeTunnel(): Promise<FakeTunnels> {
  const directory = await mkdtemp(path.join(tmpdir(), "mcp-server-tunnel-"));
  const gate = path.join(directory, "release-slow-tunnel");
  const repair = path.join(directory, "repair-broken-tunnel");
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  const cleanup = async () => {
    try {
      await client.removePlugin("mcp-e2e-tunnel");
      await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false });
    } finally {
      await client.close();
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: "mcp-e2e-tunnel", requirements: pluginRequirements }),
    );
    await writeFile(
      path.join(directory, "index.server.ts"),
      `
import { existsSync } from "node:fs";

const URL = ${JSON.stringify(FAKE_TUNNEL_ORIGIN)};

async function available() {
  return { status: "available" };
}

async function holdUntilClosed(report, signal) {
  await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  report({ type: "closed", reason: "aborted" });
}

async function waitForRelease(signal) {
  while (!existsSync(${JSON.stringify(gate)}) && !signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export default function contribute(server) {
  const disposers = [
    server.registerTunnelProvider({
      id: "mcp-e2e-tunnel",
      label: ${JSON.stringify(FAKE_TUNNEL_LABEL)},
      status: available,
      async open(_target, { report, signal }) {
        report({ type: "ready", url: URL, stability: "ephemeral" });
        await holdUntilClosed(report, signal);
      },
    }),
    server.registerTunnelProvider({
      id: "mcp-e2e-slow-tunnel",
      label: ${JSON.stringify(SLOW_TUNNEL_LABEL)},
      status: available,
      async open(_target, { report, signal }) {
        report({ type: "connecting" });
        await waitForRelease(signal);
        report({ type: "ready", url: URL, stability: "ephemeral" });
        await holdUntilClosed(report, signal);
      },
    }),
    server.registerTunnelProvider({
      id: "mcp-e2e-broken-tunnel",
      label: ${JSON.stringify(BROKEN_TUNNEL_LABEL)},
      status: available,
      async open(_target, { report, signal }) {
        if (!existsSync(${JSON.stringify(repair)})) {
          throw new Error(${JSON.stringify(BROKEN_TUNNEL_ERROR)});
        }
        report({ type: "ready", url: URL, stability: "ephemeral" });
        await holdUntilClosed(report, signal);
      },
    }),
    server.registerTunnelProvider({
      id: "mcp-e2e-missing-tunnel",
      label: ${JSON.stringify(MISSING_TUNNEL_LABEL)},
      async status() {
        return {
          status: "unavailable",
          reason: "e2e-tunnel is not installed.",
          fixHint: "Install e2e-tunnel and retry.",
        };
      },
      async open() {
        throw new Error("e2e-tunnel is not installed.");
      },
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}`,
    );
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installPluginSource({ source: directory });
    return {
      releaseSlowTunnel: () => writeFile(gate, ""),
      repairBrokenTunnel: () => writeFile(repair, ""),
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Opens the Add tunnel menu on the Tunnel row. */
export async function openTunnelPicker(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add tunnel", exact: true }).click();
}

/** The menu item for a tunnel provider, in the open Add tunnel menu. */
export function tunnelProviderOption(page: Page, label: string): Locator {
  return page.getByRole("menuitem", { name: new RegExp(`^${label}`) });
}

/** Picks a tunnel provider from the Tunnel row. */
export async function chooseTunnel(page: Page, label: string): Promise<void> {
  await openTunnelPicker(page);
  await tunnelProviderOption(page, label).click();
}

/** Stops the tunnel from the Tunnel row's menu. */
export async function stopTunnel(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Tunnel actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Stop tunnel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Add tunnel", exact: true })).toBeVisible();
}

/** Opens the OAuth row's menu, which holds Create approval code. */
export async function openOAuthMenu(page: Page): Promise<void> {
  await page.getByRole("button", { name: "OAuth actions", exact: true }).click();
}

type Preset = "read" | "orchestrate" | "full";

/** An app that registered with the daemon and opened its sign-in page in `browser`. */
export interface AppSignIn {
  browser: Page;
  clientId: string;
  verifier: string;
  redirectUri: string;
  /** Where the app's browser returns, as Paseo shows it. */
  redirectHost: string;
  callback: Server;
}

/** The app's local callback, like a CLI client that listens on loopback for its browser. */
async function startCallbackServer(): Promise<Server> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Signed in");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

/**
 * Plays an MCP app: registers it, then opens its sign-in page in `browser` the way the app
 * would open the user's browser. Returns once the page asks the owner to approve in Paseo.
 */
export async function startAppSignIn(browser: Page, clientName: string): Promise<AppSignIn> {
  const origin = getE2EDaemonOrigin();
  const callback = await startCallbackServer();
  const redirectHost = `127.0.0.1:${(callback.address() as AddressInfo).port}`;
  const redirectUri = `http://${redirectHost}/callback`;
  const registered = await fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }),
  });
  expect(registered.status).toBe(201);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URL(`${origin}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "e2e",
  }).toString();
  await browser.goto(authorize.toString());
  await expect(
    browser.getByRole("heading", { name: "Approve this sign-in in Paseo" }),
  ).toBeVisible();
  return { browser, clientId, verifier, redirectUri, redirectHost, callback };
}

/** The code the app's sign-in page shows, which the approval sheet must match. */
export async function readSignInVerificationCode(signIn: AppSignIn): Promise<string> {
  const code = (await signIn.browser.locator(".code").textContent())?.trim() ?? "";
  expect(code).toMatch(/^\d{3}-\d{3}$/);
  return code;
}

/** Types an approval code on the app's sign-in page instead of approving in Paseo. */
export async function enterApprovalCode(signIn: AppSignIn, approvalCode: string): Promise<void> {
  await signIn.browser.getByRole("link", { name: "Enter an approval code" }).click();
  await signIn.browser.getByRole("textbox", { name: "Approval code" }).fill(approvalCode);
  await signIn.browser.getByRole("button", { name: "Approve" }).click();
}

/** Waits for the sign-in page to return to the app, then exchanges the code for a token. */
export async function finishAppSignIn(signIn: AppSignIn): Promise<string> {
  await signIn.browser.waitForURL(`${signIn.redirectUri}**`);
  await new Promise((resolve) => signIn.callback.close(resolve));
  const callback = new URL(signIn.browser.url());
  const token = await fetch(`${getE2EDaemonOrigin()}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code") ?? "",
      redirect_uri: signIn.redirectUri,
      client_id: signIn.clientId,
      code_verifier: signIn.verifier,
    }),
  });
  expect(token.status).toBe(200);
  return ((await token.json()) as { access_token: string }).access_token;
}

/** Approves the app's sign-in from the prompt Paseo shows, with the chosen access. */
export async function approveSignInPrompt(page: Page, preset: Preset): Promise<void> {
  await page.getByTestId(`mcp-server-approval-preset-${preset}`).click();
  await page.getByTestId("mcp-server-approval-approve").click();
  await expect(page.getByTestId("mcp-server-approval-approve")).toHaveCount(0);
}

/** Creates a one-time approval code with the chosen access and returns it. Leaves the sheet open. */
export async function createApprovalCode(page: Page, preset: Preset): Promise<string> {
  await openOAuthMenu(page);
  await page.getByRole("menuitem", { name: /^Create approval code/ }).click();
  await page.getByTestId(`mcp-server-code-preset-${preset}`).click();
  await page.getByTestId("mcp-server-code-create").click();
  const value = page.getByTestId("mcp-server-code-value");
  await expect(value).toContainText(/[A-Z0-9]{5}-[A-Z0-9]{5}/);
  return /[A-Z0-9]{5}-[A-Z0-9]{5}/.exec((await value.textContent()) ?? "")?.[0] ?? "";
}
