import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import path from "node:path";
import { type BrowserContext, expect, type Page } from "@playwright/test";
import { gotoAppShell, openSettings } from "./app";
import { connectDaemonClient } from "./daemon-client-loader";
import { wsRoutePatternForPort } from "./daemon-port";
import { getServerId } from "./server-id";
import { openHostSection } from "./settings";

const ARTIFACT_DIR = process.env.PASEO_MCP_ARTIFACT_DIR?.trim() || null;

interface McpServerResetClient {
  configureMcpServer(patch: {
    enabled?: boolean;
    listenHost?: string;
    port?: number;
    tunnelProviderId?: string | null;
    publicUrl?: string | null;
    auth?: {
      oauth?: boolean;
      bearerTokens?: boolean;
      defaultPermissions?: string[];
    };
  }): Promise<unknown>;
  listMcpServerAccess(): Promise<{ credentials: Array<{ id: string }> }>;
  revokeMcpServerCredential(id: string): Promise<boolean>;
  connect(): Promise<void>;
  close(): Promise<void>;
}

/** Saves a named full-page screenshot when `PASEO_MCP_ARTIFACT_DIR` is set. */
export async function captureMcpScreenshot(page: Page, name: string): Promise<void> {
  if (!ARTIFACT_DIR) return;
  await mkdir(ARTIFACT_DIR, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, `${name}.png`), fullPage: true });
}

/** Allocates an ephemeral loopback port for isolated listener tests. */
export async function allocateFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate a free port"));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(port);
      });
    });
  });
}

/** Restores the worker daemon's MCP Server config and clears credentials before a scenario. */
export async function resetMcpServerState(options?: {
  enabled?: boolean;
  port?: number;
}): Promise<void> {
  const client = await connectDaemonClient<McpServerResetClient>({
    clientIdPrefix: "mcp-server-reset",
  });
  try {
    await client.configureMcpServer({
      enabled: options?.enabled ?? false,
      listenHost: "127.0.0.1",
      port: options?.port ?? 6770,
      tunnelProviderId: null,
      publicUrl: null,
      auth: { oauth: true, bearerTokens: true, defaultPermissions: [] },
    });
    const { credentials } = await client.listMcpServerAccess();
    for (const credential of credentials) {
      await client.revokeMcpServerCredential(credential.id);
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

/** Updates the listener port through the Listen address sheet. */
export async function setListenerPort(page: Page, port: number): Promise<void> {
  await page.getByTestId("mcp-server-listener").click();
  await expect(page.getByTestId("mcp-server-listener-sheet")).toBeVisible();
  await page.getByTestId("mcp-server-listener-port").fill(String(port));
  await page.getByTestId("mcp-server-listener-save").click();
  await expect(page.getByTestId("mcp-server-listener-sheet")).toBeHidden();
  await expect(page.getByTestId("mcp-server-listener")).toContainText(`127.0.0.1:${port}`);
}

/** Sets a settings switch row (`mcp-server-enabled`, `mcp-server-auth-oauth`, `mcp-server-auth-bearer`). */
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

/** Opens the Setup guides modal, inspects OpenClaw and Poke OAuth instructions, and optionally captures OpenClaw. */
export async function verifyOAuthSetupGuides(
  page: Page,
  mcpUrl: string,
  screenshotName?: string,
): Promise<void> {
  await page.getByTestId("mcp-server-connect-app").click();
  await expect(page.getByTestId("mcp-server-connect")).toBeVisible();

  await page.getByTestId("mcp-server-connect-openclaw").click();
  await expect(page.getByTestId("mcp-server-connect-snippet")).toContainText(
    `openclaw mcp set paseo '{"url":"${mcpUrl}","transport":"streamable-http","auth":"oauth"}'`,
  );
  await expect(page.getByTestId("mcp-server-token-create")).toHaveCount(0);
  if (screenshotName) {
    await captureMcpScreenshot(page, screenshotName);
  }

  await page.getByTestId("sheet-header-back").click();
  await page.getByTestId("mcp-server-connect-poke").click();
  await expect(page.getByTestId("mcp-server-connect-needs-public")).toBeVisible();

  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByTestId("mcp-server-connect")).toBeHidden();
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

/** Selects a Default access preset when both OAuth and Bearer tokens are off. */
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

interface PendingOAuthBrowserSession {
  completeAfterApproval(): Promise<string>;
  close(): Promise<void>;
}

/** Registers a PKCE client, opens `/oauth/authorize` in a second tab, and waits for the pending screen. */
export async function startOAuthBrowserSignIn(
  context: BrowserContext,
  baseUrl: string,
  clientName: string,
): Promise<PendingOAuthBrowserSession & { redirectHost: string }> {
  let resolveCallback!: (url: URL) => void;
  const callbackPromise = new Promise<URL>((resolve) => {
    resolveCallback = resolve;
  });
  let callbackPort = 0;
  const callbackServer: HttpServer = createHttpServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Signed in");
    resolveCallback(new URL(req.url ?? "/", `http://127.0.0.1:${callbackPort}`));
  });
  await new Promise<void>((resolve, reject) => {
    callbackServer.once("error", reject);
    callbackServer.listen(0, "127.0.0.1", () => resolve());
  });
  const address = callbackServer.address();
  if (!address || typeof address === "string") {
    callbackServer.close();
    throw new Error("Could not bind OAuth callback receiver");
  }
  callbackPort = address.port;
  const redirectUri = `http://127.0.0.1:${callbackPort}/callback`;
  const redirectHost = new URL(redirectUri).host;

  const browserPage = await context.newPage();
  const close = async () => {
    await browserPage.close().catch(() => undefined);
    await new Promise<void>((resolve) => callbackServer.close(() => resolve()));
  };

  try {
    const dcrRes = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }),
    });
    expect(dcrRes.status).toBe(201);
    const { client_id: clientId } = (await dcrRes.json()) as { client_id: string };

    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authUrl = new URL(`${baseUrl}/oauth/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "e2e-state");

    await browserPage.goto(authUrl.toString());
    await expect(browserPage.locator("body")).toContainText("Approve this sign-in in Paseo");

    return {
      redirectHost,
      close,
      async completeAfterApproval() {
        const callbackUrl = await callbackPromise;
        expect(callbackUrl.searchParams.get("state")).toBe("e2e-state");
        const code = callbackUrl.searchParams.get("code");
        expect(code).toBeTruthy();

        const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: code!,
            redirect_uri: redirectUri,
            client_id: clientId,
            code_verifier: verifier,
          }),
        });
        expect(tokenRes.status).toBe(200);
        const { access_token } = (await tokenRes.json()) as { access_token: string };
        return access_token;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Verifies the in-app OAuth approval modal (including close button focus), picks a preset, and approves. */
export async function approveOAuthSignIn(
  page: Page,
  options: {
    clientName: string;
    redirectHost: string;
    preset: "read" | "orchestrate" | "full";
    screenshotName?: string;
  },
): Promise<void> {
  const modal = page.getByTestId("mcp-server-approval");
  await expect(modal).toBeVisible();
  await expect(modal).toContainText(options.clientName);
  await expect(modal).toContainText(options.redirectHost);
  await expect(page.getByTestId("mcp-server-approval-code")).toHaveText(/^\d{3}-\d{3}$/);

  const closeButton = modal.getByRole("button", { name: "Close", exact: true });
  await expect(closeButton).not.toBeFocused();
  await expect(closeButton).toHaveCSS("outline-style", "none");

  await page.getByTestId(`mcp-server-approval-preset-${options.preset}`).click();
  if (options.screenshotName) {
    await captureMcpScreenshot(page, options.screenshotName);
  }
  await page.getByTestId("mcp-server-approval-approve").click();
  await expect(modal).toBeHidden();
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
