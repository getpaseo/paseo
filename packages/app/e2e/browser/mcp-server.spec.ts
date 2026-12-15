import { expect } from "@playwright/test";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";
import { test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import {
  approveSignInPrompt,
  captureMcpScreenshot,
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
  openMcpServerSettings,
  openSetupGuide,
  readSignInVerificationCode,
  resetMcpServerState,
  selectDefaultAccess,
  setSwitchRow,
  startAppSignIn,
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
    await expect(page.getByTestId("mcp-server-credentials")).toHaveText(
      "No tokens or sign-ins yet.",
    );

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
      "Turn on Require tokens or Let apps sign in to use a tunnel.",
    );
    await expect(page.getByTestId("mcp-server-tunnel").getByRole("button")).toBeDisabled();
    await expect(page.getByTestId("mcp-server-no-auth-warning")).toContainText(
      "Every app that can reach an MCP URL gets the default access below.",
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

  test("with only sign-in on, a tunnel stays allowed, an approval code signs an app in, and cloud apps get the tunnel URL", async ({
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

      await test.step("sign-in alone keeps a tunnel, and cannot be turned off under it", async () => {
        await chooseTunnel(page, FAKE_TUNNEL_LABEL);
        await expect(page.getByTestId("mcp-server-tunnel")).toContainText(FAKE_TUNNEL_ORIGIN);
        await expect(page.getByTestId("mcp-server-auth-sign-in")).toContainText(
          "Required while a tunnel is configured. Turn on the other option or remove the tunnel first.",
        );
        await expect(
          page.getByTestId("mcp-server-auth-sign-in").getByRole("switch"),
        ).toBeDisabled();
        await captureMcpScreenshot(
          page,
          "desktop-mcp-sign-in-only-tunnel",
          page.getByTestId("mcp-server-create-code"),
        );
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
