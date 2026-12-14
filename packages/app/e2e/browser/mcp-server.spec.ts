import { expect } from "@playwright/test";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";
import { test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import {
  captureMcpScreenshot,
  closeSheet,
  createBearerToken,
  fetchMcpTools,
  getE2EMcpUrl,
  openMcpServerSettings,
  openSetupGuide,
  resetMcpServerState,
  selectDefaultAccess,
  setSwitchRow,
  stripMcpServerFeature,
} from "../support/helpers/mcp-server";
import { openSettingsHost, seedSavedSettingsHosts } from "../support/helpers/settings";

test.describe("MCP Server settings", () => {
  test("starts off, turns on at the daemon /mcp URL, and serves only clients with a token", async ({
    page,
  }) => {
    await resetMcpServerState({ enabled: false });
    const mcpUrl = getE2EMcpUrl();

    await openMcpServerSettings(page);
    await expect(page.getByTestId("mcp-server-status")).toHaveText("Stopped");
    await expect(page.getByTestId("mcp-server-urls")).toContainText(
      "Turn on MCP Server to get a URL.",
    );
    await expect(page.getByTestId("mcp-server-listener")).toHaveCount(0);
    expect((await fetchMcpTools(mcpUrl)).status).toBe(404);
    await captureMcpScreenshot(page, "desktop-mcp-off");

    await setSwitchRow(page, "mcp-server-enabled", true);
    await expect(page.getByTestId("mcp-server-status")).toHaveText("Listening");
    await expect(page.getByTestId("mcp-server-url")).toContainText(mcpUrl);
    await expect(page.getByTestId("mcp-server-credentials")).toHaveText("No tokens yet.");

    const token = await createBearerToken(page, "E2E script");
    await captureMcpScreenshot(page, "desktop-mcp-tokens-on");

    expect((await fetchMcpTools(mcpUrl)).status).toBe(401);
    const withToken = await fetchMcpTools(mcpUrl, { Authorization: `Bearer ${token}` });
    expect(withToken.status).toBe(200);
    expect(withToken.tools).toContain("list_agents");
    expect(withToken.tools).not.toContain("create_agent");
  });

  test("with tokens off, disables tunnels and gives every client the default access, even with a wider token", async ({
    page,
  }) => {
    const mcpUrl = getE2EMcpUrl();
    await resetMcpServerState({ enabled: true });

    await openMcpServerSettings(page);
    await page.getByTestId("mcp-server-create-token").getByRole("button").click();
    await page.getByTestId("mcp-server-token-preset-full").click();
    await page.getByTestId("mcp-server-token-create").click();
    const fullToken = (await page.getByTestId("mcp-server-token-value").textContent()) ?? "";
    await closeSheet(page);
    expect((await fetchMcpTools(mcpUrl, { Authorization: `Bearer ${fullToken}` })).tools).toContain(
      "create_agent",
    );

    await setSwitchRow(page, "mcp-server-auth-bearer", false);
    await expect(page.getByTestId("mcp-server-tunnel")).toContainText(
      "Turn on Require tokens to use a tunnel.",
    );
    await expect(page.getByTestId("mcp-server-tunnel").getByRole("button")).toBeDisabled();
    await expect(page.getByTestId("mcp-server-no-auth-warning")).toContainText(
      "Every app that can reach an MCP URL gets the default access below, with or without a token.",
    );
    await expect(page.getByTestId("mcp-server-default-access")).toContainText("None (no tools)");
    await expect(page.getByTestId("mcp-server-create-token")).toHaveCount(0);
    await captureMcpScreenshot(page, "desktop-mcp-tokens-off-none");

    await selectDefaultAccess(page, "Read-only");
    await captureMcpScreenshot(page, "desktop-mcp-tokens-off-read");

    const anonymous = await fetchMcpTools(mcpUrl);
    expect(anonymous.status).toBe(200);
    expect(anonymous.tools).toContain("list_agents");
    const withFullToken = await fetchMcpTools(mcpUrl, { Authorization: `Bearer ${fullToken}` });
    expect(withFullToken.tools).toEqual(anonymous.tools);
  });

  test("setup guides put a new token into the client's command", async ({ page }) => {
    const mcpUrl = getE2EMcpUrl();
    await resetMcpServerState({ enabled: true });

    await openMcpServerSettings(page);
    await openSetupGuide(page, "codex");
    const snippet = page.getByTestId("mcp-server-connect-snippet");
    await expect(snippet).toContainText("export PASEO_MCP_TOKEN='<token>'");

    await page.getByTestId("mcp-server-token-create").click();
    const token = (await page.getByTestId("mcp-server-token-value").textContent()) ?? "";
    expect(token).toMatch(/^pmcp_/);
    await expect(snippet).toHaveText(
      `export PASEO_MCP_TOKEN=${token}\ncodex mcp add paseo --url ${mcpUrl} --bearer-token-env-var PASEO_MCP_TOKEN`,
    );
    await captureMcpScreenshot(page, "desktop-mcp-guide-codex");
    await closeSheet(page);
    await expect(page.getByTestId("mcp-server-credentials")).toContainText("Codex");
  });

  test("renders on a compact mobile viewport", async ({ page }) => {
    await resetMcpServerState({ enabled: true });

    await openMcpServerSettings(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("mcp-server-enabled")).toBeVisible();
    await captureMcpScreenshot(page, "compact-mcp-settings");
  });

  test("hides MCP Server for a host without the feature", async ({ page, outdatedDaemon }) => {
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
