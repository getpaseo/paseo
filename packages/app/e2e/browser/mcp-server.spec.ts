import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";
import { test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { wsRoutePatternForPort } from "../support/helpers/daemon-port";
import { getServerId } from "../support/helpers/server-id";
import {
  openHostSection,
  openSettingsHost,
  seedSavedSettingsHosts,
} from "../support/helpers/settings";

const ARTIFACT_DIR = process.env.PASEO_MCP_ARTIFACT_DIR?.trim() || null;

async function capture(page: Page, name: string): Promise<void> {
  if (!ARTIFACT_DIR) return;
  await mkdir(ARTIFACT_DIR, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, `${name}.png`), fullPage: true });
}

async function getFreePort(): Promise<number> {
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

async function openMcpServerSettings(page: Page, serverId: string): Promise<void> {
  await gotoAppShell(page);
  await openSettings(page);
  await openHostSection(page, serverId, "mcp-server");
  await expect(page.getByTestId("page-title")).toHaveText("MCP Server");
}

async function setMcpPort(page: Page, port: number): Promise<void> {
  await page.getByTestId("mcp-server-listener").click();
  await expect(page.getByTestId("mcp-server-listener-sheet")).toBeVisible();
  await page.getByTestId("mcp-server-listener-port").fill(String(port));
  await page.getByTestId("mcp-server-listener-save").click();
  await expect(page.getByTestId("mcp-server-listener-sheet")).toBeHidden();
  await expect(page.getByTestId("mcp-server-listener")).toContainText(`127.0.0.1:${port}`);
}

async function toggleSwitch(page: Page, testId: string, expectedChecked: boolean): Promise<void> {
  const row = page.getByTestId(testId);
  const toggle = row.getByRole("switch");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", String(expectedChecked));
}

async function listMcpTools(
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

async function exchangeOAuthCode(options: {
  baseUrl: string;
  clientId: string;
  code: string;
  redirectUri: string;
  verifier: string;
}): Promise<string> {
  const res = await fetch(`${options.baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: options.code,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      code_verifier: options.verifier,
    }),
  });
  expect(res.status).toBe(200);
  const payload = (await res.json()) as { access_token: string };
  return payload.access_token;
}

async function startOAuthCallbackReceiver(): Promise<{
  redirectUri: string;
  waitForCallback: () => Promise<URL>;
  close: () => Promise<void>;
}> {
  let resolveCallback!: (url: URL) => void;
  const callbackPromise = new Promise<URL>((resolve) => {
    resolveCallback = resolve;
  });
  let port = 0;
  const server: HttpServer = createHttpServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Signed in");
    resolveCallback(new URL(req.url ?? "/", `http://127.0.0.1:${port}`));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not bind OAuth callback receiver");
  }
  port = address.port;
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    waitForCallback: () => callbackPromise,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function stripMcpServerCapability(page: Page, endpoint: string): Promise<void> {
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

test.describe("MCP Server settings and OAuth approval", () => {
  test("configures listener, auth modes, setup guides, Bearer tokens, and live OAuth approval", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const serverId = getServerId();
    const port = await getFreePort();
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;
    const baseUrl = `http://127.0.0.1:${port}`;

    await openMcpServerSettings(page, serverId);

    await test.step("starts disabled with Stopped status and no URLs", async () => {
      await expect(page.getByTestId("mcp-server-listener-status")).toHaveText("Stopped");
      await expect(page.getByTestId("mcp-server-urls")).toContainText(
        "Turn on MCP Server to get a URL.",
      );
      await capture(page, "desktop-mcp-off");
    });

    await test.step("configures a free port and enables the MCP Server", async () => {
      await setMcpPort(page, port);
      await toggleSwitch(page, "mcp-server-enabled", true);
      await expect(page.getByTestId("mcp-server-listener-status")).toHaveText("Listening");
      await expect(page.getByTestId("mcp-server-url")).toContainText(mcpUrl);
      await expect(page.getByTestId("mcp-server-create-token")).toBeVisible();
      await expect(page.getByTestId("mcp-server-create-code")).toBeVisible();
      await capture(page, "desktop-mcp-on-both-auth");
    });

    await test.step("checks Setup guides for OAuth 2.1 steps on OpenClaw, Poke, and Grok Bot", async () => {
      await page.getByTestId("mcp-server-connect-app").click();
      await expect(page.getByTestId("mcp-server-connect")).toBeVisible();

      await page.getByTestId("mcp-server-connect-openclaw").click();
      await expect(page.getByTestId("mcp-server-connect-snippet")).toContainText(
        `openclaw mcp set paseo '{"url":"${mcpUrl}","transport":"streamable-http","auth":"oauth"}'`,
      );
      await expect(page.getByTestId("mcp-server-token-create")).toHaveCount(0);
      await capture(page, "desktop-mcp-guide-openclaw");

      await page.getByTestId("sheet-header-back").click();
      await page.getByTestId("mcp-server-connect-poke").click();
      await expect(page.getByTestId("mcp-server-connect-needs-public")).toBeVisible();

      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(page.getByTestId("mcp-server-connect")).toBeHidden();
    });

    let issuedToken = "";
    await test.step("switches to Bearer-only mode, creates a token, and calls /mcp", async () => {
      await toggleSwitch(page, "mcp-server-auth-oauth", false);
      await expect(page.getByTestId("mcp-server-create-code")).toHaveCount(0);
      await expect(page.getByTestId("mcp-server-create-token")).toBeVisible();
      await capture(page, "desktop-mcp-bearer-only");

      await page
        .getByTestId("mcp-server-create-token")
        .getByRole("button", { name: "Create token", exact: true })
        .click();
      await page.getByTestId("mcp-server-token-name").fill("E2E script");
      await page.getByTestId("mcp-server-token-create").click();
      const tokenEl = page.getByTestId("mcp-server-token-value");
      await expect(tokenEl).toBeVisible();
      issuedToken = (await tokenEl.textContent()) ?? "";
      expect(issuedToken).toMatch(/^pmcp_/);
      await page.getByRole("button", { name: "Close", exact: true }).click();

      await expect(page.getByTestId("mcp-server-credentials")).toContainText("E2E script");
      const unauthResult = await listMcpTools(mcpUrl);
      expect(unauthResult.status).toBe(401);
      const tokenResult = await listMcpTools(mcpUrl, { Authorization: `Bearer ${issuedToken}` });
      expect(tokenResult.status).toBe(200);
      expect(tokenResult.tools.length).toBeGreaterThan(0);
    });

    await test.step("disables Bearer tokens too, picks Default access, and serves unauthenticated /mcp", async () => {
      await toggleSwitch(page, "mcp-server-auth-bearer", false);
      await expect(page.getByTestId("mcp-server-no-auth-warning")).toBeVisible();
      await expect(page.getByTestId("mcp-server-default-access")).toContainText("None (no tools)");
      await capture(page, "desktop-mcp-no-auth-none");

      await page.getByRole("button", { name: /Default access:/ }).click();
      await page.getByRole("menuitem", { name: "Read-only", exact: true }).click();
      await expect(page.getByTestId("mcp-server-default-access")).toContainText("Read-only");
      await capture(page, "desktop-mcp-no-auth-read");

      const openResult = await listMcpTools(mcpUrl);
      expect(openResult.status).toBe(200);
      expect(openResult.tools.length).toBeGreaterThan(0);
    });

    await test.step("re-enables OAuth, triggers live sign-in approval modal without close-button focus ring, and approves", async () => {
      await toggleSwitch(page, "mcp-server-auth-oauth", true);
      await toggleSwitch(page, "mcp-server-auth-bearer", true);
      await expect(page.getByTestId("mcp-server-no-auth-warning")).toHaveCount(0);

      const receiver = await startOAuthCallbackReceiver();
      const browserPage = await context.newPage();
      try {
        const redirectUri = receiver.redirectUri;
        const callbackHost = new URL(redirectUri).host;
        const dcrRes = await fetch(`${baseUrl}/oauth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "E2E OAuth Client",
            redirect_uris: [redirectUri],
          }),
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

        const approvalModal = page.getByTestId("mcp-server-approval");
        await expect(approvalModal).toBeVisible();
        await expect(approvalModal).toContainText("E2E OAuth Client");
        await expect(approvalModal).toContainText(callbackHost);
        await expect(page.getByTestId("mcp-server-approval-code")).toHaveText(/^\d{3}-\d{3}$/);

        // Verify the top-right close button is not auto-focused with a visible outline ring.
        const closeButton = approvalModal.getByRole("button", { name: "Close", exact: true });
        await expect(closeButton).not.toBeFocused();
        await expect(closeButton).toHaveCSS("outline-style", "none");

        await page.getByTestId("mcp-server-approval-preset-orchestrate").click();
        await capture(page, "desktop-mcp-approval-modal");

        await page.getByTestId("mcp-server-approval-approve").click();
        await expect(approvalModal).toBeHidden();

        const callbackUrl = await receiver.waitForCallback();
        expect(callbackUrl.searchParams.get("state")).toBe("e2e-state");
        const code = callbackUrl.searchParams.get("code");
        expect(code).toBeTruthy();

        const oauthToken = await exchangeOAuthCode({
          baseUrl,
          clientId,
          code: code!,
          redirectUri,
          verifier,
        });
        const oauthResult = await listMcpTools(mcpUrl, { Authorization: `Bearer ${oauthToken}` });
        expect(oauthResult.status).toBe(200);
        expect(oauthResult.tools.length).toBeGreaterThan(0);

        await expect(page.getByTestId("mcp-server-credentials")).toContainText("E2E OAuth Client");
        await expect(page.getByTestId("mcp-server-credentials")).toContainText("Orchestrate");
      } finally {
        await browserPage.close();
        await receiver.close();
      }
    });

    await test.step("captures compact mobile viewport layout", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByTestId("mcp-server-enabled")).toBeVisible();
      await capture(page, "compact-mcp-settings");
    });
  });

  test("gates MCP Server entry on server_info.features.mcpServer for older daemons", async ({
    page,
    outdatedDaemon,
  }) => {
    await stripMcpServerCapability(page, outdatedDaemon.endpoint);
    await seedSavedSettingsHosts(page, [outdatedDaemon]);
    await page.reload();
    await openSettings(page);
    await openSettingsHost(page, outdatedDaemon.serverId);

    const sidebar = page.getByTestId("settings-sidebar");
    await expect(sidebar.getByTestId("settings-host-section-daemon")).toBeVisible();
    await expect(sidebar.getByTestId("settings-host-section-mcp-server")).toHaveCount(0);

    await page.evaluate(() => {
      const nonce = localStorage.getItem("@paseo:e2e-seed-nonce");
      if (nonce) localStorage.setItem("@paseo:e2e-disable-default-seed-once", nonce);
    });
    await page.goto(buildSettingsHostSectionRoute(outdatedDaemon.serverId, "mcp-server"));
    await expect(page.getByTestId("mcp-server-unavailable")).toHaveText(
      "Update this host to run the MCP Server.",
    );
  });
});
