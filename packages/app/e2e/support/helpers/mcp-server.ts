import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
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
      auth: { bearerTokens: true, defaultPermissions: [] },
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

/** Sets a settings switch row (`mcp-server-enabled`, `mcp-server-auth-bearer`). */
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

/** Opens a setup guide in the Connect an app sheet. */
export async function openSetupGuide(page: Page, appId: string): Promise<void> {
  await page.getByTestId("mcp-server-connect-app").click();
  await expect(page.getByTestId("mcp-server-connect")).toBeVisible();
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
