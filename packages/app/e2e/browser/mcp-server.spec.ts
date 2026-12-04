import { expect } from "@playwright/test";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";
import { test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import {
  allocateFreePort,
  approveOAuthSignIn,
  captureMcpScreenshot,
  createBearerToken,
  fetchMcpTools,
  openMcpServerSettings,
  resetMcpServerState,
  selectDefaultAccess,
  setListenerPort,
  setSwitchRow,
  startOAuthBrowserSignIn,
  stripMcpServerFeature,
  verifyOAuthSetupGuides,
} from "../support/helpers/mcp-server";
import { openSettingsHost, seedSavedSettingsHosts } from "../support/helpers/settings";

test.describe("MCP Server settings and OAuth approval", () => {
  test("starts disabled, enables on a configured port, shows OAuth setup guides, and serves Bearer tokens", async ({
    page,
  }) => {
    await resetMcpServerState({ enabled: false });
    const port = await allocateFreePort();
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;

    await openMcpServerSettings(page);

    await expect(page.getByTestId("mcp-server-listener-status")).toHaveText("Stopped");
    await expect(page.getByTestId("mcp-server-urls")).toContainText(
      "Turn on MCP Server to get a URL.",
    );
    await captureMcpScreenshot(page, "desktop-mcp-off");

    await setListenerPort(page, port);
    await setSwitchRow(page, "mcp-server-enabled", true);
    await expect(page.getByTestId("mcp-server-listener-status")).toHaveText("Listening");
    await expect(page.getByTestId("mcp-server-url")).toContainText(mcpUrl);
    await expect(page.getByTestId("mcp-server-create-token")).toBeVisible();
    await expect(page.getByTestId("mcp-server-create-code")).toBeVisible();
    await captureMcpScreenshot(page, "desktop-mcp-on-both-auth");

    await verifyOAuthSetupGuides(page, mcpUrl, "desktop-mcp-guide-openclaw");

    await setSwitchRow(page, "mcp-server-auth-oauth", false);
    await expect(page.getByTestId("mcp-server-create-code")).toHaveCount(0);
    await expect(page.getByTestId("mcp-server-create-token")).toBeVisible();
    await captureMcpScreenshot(page, "desktop-mcp-bearer-only");

    const issuedToken = await createBearerToken(page, "E2E script");
    expect((await fetchMcpTools(mcpUrl)).status).toBe(401);

    const tokenResult = await fetchMcpTools(mcpUrl, { Authorization: `Bearer ${issuedToken}` });
    expect(tokenResult.status).toBe(200);
    expect(tokenResult.tools.length).toBeGreaterThan(0);
  });

  test("warns and applies Default access when both OAuth and Bearer tokens are disabled", async ({
    page,
  }) => {
    const port = await allocateFreePort();
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;
    await resetMcpServerState({ enabled: true, port });

    await openMcpServerSettings(page);
    await setSwitchRow(page, "mcp-server-auth-oauth", false);
    await setSwitchRow(page, "mcp-server-auth-bearer", false);

    await expect(page.getByTestId("mcp-server-no-auth-warning")).toBeVisible();
    await expect(page.getByTestId("mcp-server-default-access")).toContainText("None (no tools)");
    await captureMcpScreenshot(page, "desktop-mcp-no-auth-none");

    await selectDefaultAccess(page, "Read-only");
    await captureMcpScreenshot(page, "desktop-mcp-no-auth-read");

    const openResult = await fetchMcpTools(mcpUrl);
    expect(openResult.status).toBe(200);
    expect(openResult.tools.length).toBeGreaterThan(0);
  });

  test("prompts in-app for live OAuth sign-in without focusing close and issues an OAuth token", async ({
    page,
    context,
  }) => {
    const port = await allocateFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const mcpUrl = `${baseUrl}/mcp`;
    await resetMcpServerState({ enabled: true, port });

    await openMcpServerSettings(page);

    const signIn = await startOAuthBrowserSignIn(context, baseUrl, "E2E OAuth Client");
    try {
      await approveOAuthSignIn(page, {
        clientName: "E2E OAuth Client",
        redirectHost: signIn.redirectHost,
        preset: "orchestrate",
        screenshotName: "desktop-mcp-approval-modal",
      });

      const oauthToken = await signIn.completeAfterApproval();
      const oauthResult = await fetchMcpTools(mcpUrl, { Authorization: `Bearer ${oauthToken}` });
      expect(oauthResult.status).toBe(200);
      expect(oauthResult.tools.length).toBeGreaterThan(0);

      await expect(page.getByTestId("mcp-server-credentials")).toContainText("E2E OAuth Client");
      await expect(page.getByTestId("mcp-server-credentials")).toContainText("Orchestrate");
    } finally {
      await signIn.close();
    }
  });

  test("renders MCP Server settings cleanly on a compact mobile viewport", async ({ page }) => {
    const port = await allocateFreePort();
    await resetMcpServerState({ enabled: true, port });

    await openMcpServerSettings(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("mcp-server-enabled")).toBeVisible();
    await captureMcpScreenshot(page, "compact-mcp-settings");
  });

  test("gates MCP Server entry on server_info.features.mcpServer for older daemons", async ({
    page,
    outdatedDaemon,
  }) => {
    await stripMcpServerFeature(page, outdatedDaemon.endpoint);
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
