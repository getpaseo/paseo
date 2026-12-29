import { expect } from "@playwright/test";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";
import { test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import {
  approveSignInPrompt,
  BROKEN_TUNNEL_ERROR,
  BROKEN_TUNNEL_LABEL,
  captureMcpScreenshot,
  captureMcpScreenshotInBothThemes,
  chooseTunnel,
  closeSheet,
  createApprovalCode,
  createBearerToken,
  enterApprovalCode,
  FAKE_TUNNEL_LABEL,
  FAKE_TUNNEL_ORIGIN,
  fetchMcpTools,
  finishAppSignIn,
  getE2EMcpUrl,
  installFakeTunnel,
  MISSING_TUNNEL_LABEL,
  openConnectSheet,
  openMcpServerSettings,
  openOAuthMenu,
  openSetupGuide,
  openTunnelPicker,
  readSignInVerificationCode,
  resetMcpServerState,
  selectDefaultAccess,
  setSwitchRow,
  SLOW_TUNNEL_LABEL,
  startAppSignIn,
  stopTunnel,
  tunnelProviderOption,
} from "../support/helpers/mcp-server";
import { stripServerFeature } from "../support/helpers/server-features";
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
      "Turn on MCP Server to get a URL",
    );
    await expect(page.getByTestId("mcp-server-listener")).toHaveCount(0);
    expect((await fetchMcpTools(mcpUrl)).status).toBe(404);
    await captureMcpScreenshot(page, "desktop-mcp-off");

    await setSwitchRow(page, "mcp-server-enabled", true);
    await expect(page.getByTestId("mcp-server-status")).toHaveText("Listening");
    await expect(page.getByTestId("mcp-server-url")).toContainText(mcpUrl);
    await expect(page.getByTestId("mcp-server-credentials")).toHaveText(
      "No tokens or sign-ins yet.",
    );

    const token = await createBearerToken(page, "E2E script");
    await captureMcpScreenshotInBothThemes(page, "desktop-mcp-tokens-on");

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
      "Turn on Bearer tokens or OAuth to use a tunnel",
    );
    await expect(page.getByRole("button", { name: "Add tunnel", exact: true })).toBeDisabled();
    await expect(page.getByTestId("mcp-server-no-auth-warning")).toContainText(
      "Every client that can reach an MCP URL gets the default access below.",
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
    await openConnectSheet(page);
    await expect(page.getByTestId("mcp-server-connect")).toContainText("Other MCP client");
    await captureMcpScreenshot(page, "desktop-mcp-connect-clients");
    await page.getByTestId("mcp-server-connect-codex").click();
    const snippet = page.getByTestId("mcp-server-connect-snippet");
    await expect(snippet).toContainText("export PASEO_MCP_TOKEN='<token>'");

    await page.getByTestId("mcp-server-token-create").click();
    const token = (await page.getByTestId("mcp-server-token-value").textContent()) ?? "";
    expect(token).toMatch(/^pmcp_/);
    await expect(snippet).toHaveText(
      `export PASEO_MCP_TOKEN=${token}\ncodex mcp add paseo --url ${mcpUrl} --bearer-token-env-var PASEO_MCP_TOKEN`,
    );
    const codexDocs = page.getByRole("link", { name: "Codex MCP docs" });
    await expect(codexDocs).toBeVisible();
    await captureMcpScreenshot(page, "desktop-mcp-guide-codex", codexDocs);
    await closeSheet(page);
    await expect(page.getByTestId("mcp-server-credentials")).toContainText("Codex");

    await openSetupGuide(page, "hermes");
    await page.getByTestId("mcp-server-token-create").click();
    const hermesToken = (await page.getByTestId("mcp-server-token-value").textContent()) ?? "";
    await expect(snippet).toHaveText(
      `mcp_servers:\n  paseo:\n    url: "${mcpUrl}"\n    headers:\n      Authorization: "Bearer ${hermesToken}"`,
    );
    const hermesDocs = page.getByRole("link", { name: "Hermes Agent MCP docs" });
    await expect(hermesDocs).toBeVisible();
    await captureMcpScreenshot(page, "desktop-mcp-guide-hermes", hermesDocs);
    await closeSheet(page);
    await expect(page.getByTestId("mcp-server-credentials")).toContainText("Hermes Agent");

    await page.setViewportSize({ width: 390, height: 844 });
    await openSetupGuide(page, "hermes");
    await expect(hermesDocs).toBeVisible();
    await captureMcpScreenshot(page, "compact-mcp-guide-hermes", hermesDocs);
  });

  for (const layout of [
    { name: "desktop", viewport: { width: 1280, height: 720 } },
    { name: "compact", viewport: { width: 390, height: 844 } },
  ]) {
    test(`${layout.name}: an app signs in once the owner approves it in Paseo, with only the access granted`, async ({
      page,
      context,
    }) => {
      const mcpUrl = getE2EMcpUrl();
      await resetMcpServerState({ enabled: true });

      await openMcpServerSettings(page);
      await page.setViewportSize(layout.viewport);
      await setSwitchRow(page, "mcp-server-auth-sign-in", true);
      await expect(page.getByTestId("mcp-server-auth-bearer").getByRole("switch")).toHaveAttribute(
        "aria-checked",
        "true",
      );
      await expect(page.getByTestId("mcp-server-default-access")).toHaveCount(0);
      await captureMcpScreenshot(
        page,
        `${layout.name}-mcp-sign-in-and-tokens`,
        page.getByTestId("mcp-server-auth-sign-in"),
      );

      const signIn = await test.step("the app opens its sign-in page", async () =>
        startAppSignIn(await context.newPage(), "E2E App"));
      const verificationCode = await readSignInVerificationCode(signIn);

      await test.step("Paseo asks the owner with the same code", async () => {
        await page.bringToFront();
        await expect(page.getByText("E2E App wants to use Paseo tools on")).toBeVisible();
        await expect(page.getByTestId("mcp-server-approval-redirect")).toHaveText(
          signIn.redirectHost,
        );
        await expect(page.getByTestId("mcp-server-approval-code")).toHaveText(verificationCode);
        await captureMcpScreenshot(page, `${layout.name}-mcp-approval-sheet`);
        await approveSignInPrompt(page, "read");
      });

      const token = await finishAppSignIn(signIn);
      expect((await fetchMcpTools(mcpUrl)).status).toBe(401);
      const signedIn = await fetchMcpTools(mcpUrl, { Authorization: `Bearer ${token}` });
      expect(signedIn.status).toBe(200);
      expect(signedIn.tools).toContain("list_agents");
      expect(signedIn.tools).not.toContain("create_agent");
      await expect(page.getByTestId("mcp-server-credentials")).toContainText(
        `Signed in · ${signIn.redirectHost} · Read-only`,
      );
      await captureMcpScreenshot(
        page,
        `${layout.name}-mcp-signed-in`,
        page.getByTestId("mcp-server-credentials"),
      );
    });
  }

  test("with only OAuth on, a tunnel stays allowed, an approval code signs a client in, and cloud clients get the tunnel URL", async ({
    page,
    context,
  }) => {
    const mcpUrl = getE2EMcpUrl();
    await resetMcpServerState({ enabled: true });
    const tunnel = await installFakeTunnel();
    try {
      await openMcpServerSettings(page);
      await setSwitchRow(page, "mcp-server-auth-sign-in", true);
      await setSwitchRow(page, "mcp-server-auth-bearer", false);
      await expect(page.getByTestId("mcp-server-no-auth-warning")).toHaveCount(0);
      await expect(page.getByTestId("mcp-server-default-access")).toHaveCount(0);
      await expect(page.getByTestId("mcp-server-create-token")).toHaveCount(0);

      await test.step("OAuth alone keeps a tunnel, and cannot be turned off under it", async () => {
        await chooseTunnel(page, FAKE_TUNNEL_LABEL);
        await expect(page.getByTestId("mcp-server-tunnel")).toContainText(
          `${FAKE_TUNNEL_ORIGIN}/mcp`,
        );
        await expect(page.getByTestId("mcp-server-auth-sign-in")).toContainText(
          "Required while a tunnel is set. Turn on the other one or stop the tunnel first.",
        );
        await expect(
          page.getByTestId("mcp-server-auth-sign-in").getByRole("switch"),
        ).toBeDisabled();
        await captureMcpScreenshot(
          page,
          "desktop-mcp-sign-in-only-tunnel",
          page.getByTestId("mcp-server-auth-sign-in"),
        );
      });

      await test.step("Create approval code lives in the OAuth menu", async () => {
        await openOAuthMenu(page);
        await expect(page.getByRole("menuitem", { name: /^Create approval code/ })).toBeVisible();
        await captureMcpScreenshot(page, "desktop-mcp-approval-menu");
        await page.keyboard.press("Escape");
      });

      const approvalCode = await test.step("the owner creates an approval code", async () => {
        const code = await createApprovalCode(page, "orchestrate");
        await captureMcpScreenshot(page, "desktop-mcp-approval-code-sheet");
        await closeSheet(page);
        return code;
      });

      const signIn = await startAppSignIn(await context.newPage(), "Code App");
      await enterApprovalCode(signIn, approvalCode);
      const token = await finishAppSignIn(signIn);
      const signedIn = await fetchMcpTools(mcpUrl, { Authorization: `Bearer ${token}` });
      expect(signedIn.tools).toContain("list_agents");
      await page.bringToFront();
      await expect(page.getByTestId("mcp-server-approval-approve")).toHaveCount(0);
      await expect(page.getByTestId("mcp-server-credentials")).toContainText(
        `Signed in · ${signIn.redirectHost} · Orchestrate`,
      );

      await test.step("Claude connects through the tunnel's HTTPS URL", async () => {
        await openSetupGuide(page, "claude");
        await expect(page.getByTestId("mcp-server-connect-url")).toHaveText(
          `${FAKE_TUNNEL_ORIGIN}/mcp`,
        );
        await expect(page.getByTestId("mcp-server-connect-open")).toHaveText("Open Claude");
        await expect(page.getByRole("link", { name: "Claude MCP docs" })).toBeVisible();
        await captureMcpScreenshot(page, "desktop-mcp-guide-claude");
        await closeSheet(page);
        await openSetupGuide(page, "chatgpt");
        await expect(page.getByTestId("mcp-server-connect-url")).toHaveText(
          `${FAKE_TUNNEL_ORIGIN}/mcp`,
        );
        await captureMcpScreenshot(page, "desktop-mcp-guide-chatgpt");
        await closeSheet(page);
      });
    } finally {
      await resetMcpServerState({ enabled: false });
      await tunnel.cleanup();
    }
  });

  for (const layout of [
    { name: "desktop", viewport: { width: 1280, height: 720 } },
    { name: "compact", viewport: { width: 390, height: 844 } },
  ]) {
    test(`${layout.name}: a tunnel shows connecting, then its URL, and a provider that fails or cannot run says why`, async ({
      page,
    }) => {
      await resetMcpServerState({ enabled: true });
      const tunnels = await installFakeTunnel();
      const tunnelRow = page.getByTestId("mcp-server-tunnel");
      try {
        await openMcpServerSettings(page);
        await page.setViewportSize(layout.viewport);

        await test.step("a provider that cannot run is listed but cannot be chosen", async () => {
          await openTunnelPicker(page);
          const missing = tunnelProviderOption(page, MISSING_TUNNEL_LABEL);
          await expect(missing).toContainText("Unavailable");
          await expect(missing).toBeDisabled();
          await captureMcpScreenshot(page, `${layout.name}-mcp-tunnel-unavailable`);
        });

        await test.step("a chosen tunnel shows connecting until its URL is ready", async () => {
          await tunnelProviderOption(page, SLOW_TUNNEL_LABEL).click();
          await expect(tunnelRow).toContainText("Connecting...");
          await expect(tunnelRow).not.toContainText("Stopped");
          await captureMcpScreenshot(page, `${layout.name}-mcp-tunnel-connecting`, tunnelRow);

          await tunnels.releaseSlowTunnel();
          await expect(tunnelRow).toContainText(`${FAKE_TUNNEL_ORIGIN}/mcp`);
          await expect(tunnelRow).toContainText(`${SLOW_TUNNEL_LABEL} · Changes when it restarts`);
          await expect(tunnelRow.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
          await captureMcpScreenshotInBothThemes(
            page,
            `${layout.name}-mcp-tunnel-active`,
            tunnelRow,
          );
          await stopTunnel(page);
        });

        await test.step("a tunnel that fails to open shows its error and retries", async () => {
          await chooseTunnel(page, BROKEN_TUNNEL_LABEL);
          await expect(tunnelRow).toContainText("Could not open the tunnel");
          await expect(page.getByTestId("mcp-server-tunnel-error")).toHaveText(BROKEN_TUNNEL_ERROR);
          await expect(tunnelRow).not.toContainText("Stopped");
          await captureMcpScreenshot(page, `${layout.name}-mcp-tunnel-error`, tunnelRow);

          await tunnels.repairBrokenTunnel();
          await tunnelRow.getByRole("button", { name: "Retry", exact: true }).click();
          await expect(tunnelRow).toContainText(`${FAKE_TUNNEL_ORIGIN}/mcp`);
          await expect(page.getByTestId("mcp-server-tunnel-error")).toHaveCount(0);
          await stopTunnel(page);
        });
      } finally {
        await resetMcpServerState({ enabled: false });
        await tunnels.cleanup();
      }
    });
  }

  test("renders on a compact mobile viewport", async ({ page }) => {
    await resetMcpServerState({ enabled: true });

    await openMcpServerSettings(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("mcp-server-enabled")).toBeVisible();
    await captureMcpScreenshot(page, "compact-mcp-settings");
  });

  test("hides MCP Server for a host without the feature", async ({ page, outdatedDaemon }) => {
    await stripServerFeature(page, {
      port: outdatedDaemon.endpoint.split(":")[1],
      feature: "mcpServer",
    });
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
