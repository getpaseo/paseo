import type { Page } from "@playwright/test";
import {
  openGlobalNewWorkspaceComposer,
  fillNewWorkspaceDraft,
  expectNewWorkspaceDraft,
} from "../support/helpers/new-workspace";
import { readFile, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { WSOutboundMessageSchema } from "@getpaseo/protocol/messages";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { expect, test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { getE2EDaemonPort, wsRoutePatternForPort } from "../support/helpers/daemon-port";
import { TEST_HOST_LABEL } from "../support/helpers/daemon-registry";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { getServerId } from "../support/helpers/server-id";
import {
  expectSettingsHeader,
  expectProviderNotOnHost,
  expectProviderPageLoaded,
  gotoProviderPage,
  openClientHostSettings,
  openSettingsHost,
  openHostSection,
  expectHostLabelDisplayed,
  clickEditHostLabel,
  expectHostLabelEditMode,
  expectHostConnectionsCard,
  expectHostInjectMcpCard,
  expectHostActionCards,
  expectHostProvidersCard,
  expectHostNoDaemonLifecycleRow,
  expectRetiredSidebarSectionsAbsent,
  expectHostPageVisible,
  seedSavedSettingsHosts,
  selectSettingsHost,
  expectNoHostRefusalSheet,
  expectHostRefusalSheet,
  dismissHostRefusalSheet,
  expectHostPasswordRefusalInline,
  reopenHostPasswordRefusalSheet,
  submitHostRefusalPassword,
  expectHostRefusalPasswordError,
  addDirectHostFromSettings,
  expectAddHostFieldDrawnAsInput,
  selectHostConnectionType,
  expectHostOnlineWithoutError,
  expectIdleAgentRelease,
  editRestartRecoveryPrompt,
  expectRestartRecoveryEnabled,
  expectRestartRecoveryPrompt,
  setRestartRecoveryEnabled,
  setIdleAgentRelease,
} from "../support/helpers/settings";

async function holdInstructionPolicy(page: Page, port: string) {
  let releasePolicy = false;
  let fetchedWorkspaces = false;
  const heldResponses: (() => void)[] = [];
  await page.routeWebSocket(wsRoutePatternForPort(port), (browser) => {
    const server = browser.connectToServer();
    server.onMessage((message) => {
      if (typeof message === "string" && message.includes('"fetch_workspaces_response"')) {
        fetchedWorkspaces = true;
      }
      if (typeof message === "string" && message.includes('"host.instructions.manage.response"')) {
        const frame = WSOutboundMessageSchema.parse(JSON.parse(message));
        if (
          frame.type === "session" &&
          frame.message.type === "host.instructions.manage.response"
        ) {
          frame.message.payload.requests = ["Build review", "Release review"].map(
            (agentTitle, index) => ({
              id: `00000000-0000-4000-8000-00000000000${index}`,
              sourceId: "test-instruction-sender",
              workspaceId: "receiving-workspace",
              agentId: `conversation-${index}`,
              agentTitle,
              prompt: "Run the local checks",
            }),
          );
          const sendResponse = () => browser.send(JSON.stringify(frame));
          if (releasePolicy) sendResponse();
          else heldResponses.push(sendResponse);
          return;
        }
      }
      browser.send(message);
    });
  });
  return {
    responsesHeld: () => heldResponses.length,
    workspacesFetched: () => fetchedWorkspaces,
    release() {
      releasePolicy = true;
      for (const send of heldResponses.splice(0)) send();
    },
  };
}

async function omitHostInstructionCapability(page: Page, port: string) {
  await page.routeWebSocket(wsRoutePatternForPort(port), (browser) => {
    const server = browser.connectToServer();
    server.onMessage((message) => {
      if (typeof message === "string" && message.includes('"server_info"')) {
        const frame = WSOutboundMessageSchema.parse(JSON.parse(message));
        if (
          frame.type === "session" &&
          frame.message.type === "status" &&
          frame.message.payload.status === "server_info" &&
          frame.message.payload.features
        ) {
          Reflect.deleteProperty(
            frame.message.payload.features,
            "hostInstructionWorkspacePolicies",
          );
          browser.send(JSON.stringify(frame));
          return;
        }
      }
      browser.send(message);
    });
  });
}

test.describe("Settings host page", () => {
  test("visits host settings and opens the label editor", async ({ page }) => {
    const serverId = getServerId();
    const port = getE2EDaemonPort();
    await gotoAppShell(page);
    await openSettings(page);
    await test.step("client host detail shows the seeded connection endpoint and label editor", async () => {
      await openClientHostSettings(page, serverId);
      await expectHostConnectionsCard(page, port);
      await expectHostLabelDisplayed(page);
      await clickEditHostLabel(page);
      await expectHostLabelEditMode(page, TEST_HOST_LABEL);
      await page.keyboard.press("Escape");
    });
    await test.step("devices section shows the incoming instruction policy", async () => {
      await openHostSection(page, serverId, "devices");
      const instructions = page.getByTestId("host-instructions-section");
      await expect(instructions).toBeVisible();
      await expect(instructions.getByText("Ask each time")).toBeVisible();
      const save = instructions.getByRole("button", { name: "Save instruction policy" });
      await expect(save).toBeDisabled();
      const button = await save.boundingBox();
      const policy = await instructions.getByText("Ask each time").boundingBox();
      expect(button?.y).toBeGreaterThan((policy?.y ?? 0) + (policy?.height ?? 0));
    });
    await test.step("tools section shows the inject MCP toggle", async () => {
      await openHostSection(page, serverId, "tools");
      await expectSettingsHeader(page, "Tools & prompts");
      await expectHostInjectMcpCard(page);
    });
    await test.step("providers section shows the providers card", async () => {
      await expectHostProvidersCard(page, serverId);
      await expectSettingsHeader(page, "Providers");
    });
    await test.step("daemon section shows restart and client host shows remove", async () => {
      await openHostSection(page, serverId, "daemon");
      await expectSettingsHeader(page, "Daemon");
      await expectHostActionCards(page, serverId);
    });
    await test.step("daemon section does not render daemon lifecycle controls for a remote daemon", async () => {
      await openHostSection(page, serverId, "daemon");

      await expectHostNoDaemonLifecycleRow(page);
    });
    await test.step("settings sidebar exposes the flat App and Host section rows", async () => {
      await expectRetiredSidebarSectionsAbsent(page);
    });
  });

  test("instruction overrides wait for the saved policies", async ({ page }) => {
    const serverId = getServerId();
    const port = getE2EDaemonPort();
    const hydration = await holdInstructionPolicy(page, port);
    await seedSavedSettingsHosts(page, [
      { serverId, label: TEST_HOST_LABEL, endpoint: `127.0.0.1:${port}` },
      { serverId: "test-instruction-sender", label: "Instruction sender", endpoint: "127.0.0.1:1" },
    ]);
    await page.reload();
    await openSettings(page);
    await openSettingsHost(page, serverId);
    await openHostSection(page, serverId, "devices");
    await expect.poll(hydration.responsesHeld).toBeGreaterThan(0);
    await expect.poll(hydration.workspacesFetched).toBe(true);
    await page.getByTestId("host-instruction-source").click();
    await page.getByText("Instruction sender", { exact: true }).last().click();
    await expect(page.getByTestId("host-instruction-policy")).toBeDisabled();
    await expect(page.getByTestId("host-instruction-workspace")).toBeDisabled();

    hydration.release();
    await expect(page.getByTestId("host-instruction-policy")).toBeEnabled();
    await expect(page.getByTestId("host-instruction-workspace")).toBeEnabled();
    const instructions = page.getByTestId("host-instructions-section");
    await expect(instructions.getByText(/Instruction sender is offline/)).toBeVisible();
    await expect(
      instructions.getByRole("button", { name: "Save instruction policy" }),
    ).toBeDisabled();
    await expect(instructions.getByText("Build review · conversation-0")).toBeVisible();
    await expect(instructions.getByText("Release review · conversation-1")).toBeVisible();
    await expect(instructions.getByText("Run the local checks", { exact: true })).toHaveCount(2);
    const deny = instructions.getByRole("button", { name: "Deny", exact: true }).first();
    await deny.click();
    await expect(
      instructions.getByText("Could not update incoming instructions. Try again."),
    ).toBeVisible();
    await expect(instructions.getByText("Instruction does not exist")).toHaveCount(0);
    await expect(deny).toBeEnabled();
  });

  test("shares and revokes workspace activity independently of instructions", async ({
    page,
  }, testInfo) => {
    const readerId = getServerId();
    const receiver = await startIsolatedHostDaemon("srv_e2e_activity_receiver", {
      mutableRelay: { enabled: true },
    });
    const client = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "activity-summary",
      port: receiver.port,
    });
    try {
      const directory = path.join(receiver.paseoHome, "Release checks");
      await mkdir(directory);
      const { workspace } = await client.createWorkspace({
        source: { kind: "directory", path: directory },
      });
      if (!workspace) throw new Error("Could not create summary workspace");
      await seedSavedSettingsHosts(page, [
        {
          serverId: readerId,
          label: "Build workstation",
          endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
        },
        {
          serverId: receiver.serverId,
          label: "Review host",
          endpoint: `127.0.0.1:${receiver.port}`,
        },
      ]);
      await page.reload();
      await openSettings(page);
      await selectSettingsHost(page, receiver.serverId);
      await openSettingsHost(page, receiver.serverId);
      await openHostSection(page, receiver.serverId, "devices");
      const panel = page.getByTestId("host-activity-summary-panel");
      const share = panel.getByRole("button", { name: "Share activity summary", exact: true });
      await expect(share).toBeDisabled();
      await panel.getByTestId("host-activity-summary-reader").click();
      await page.getByRole("option", { name: "Build workstation", exact: true }).click();
      await panel.getByTestId("host-activity-summary-workspace").click();
      await page.getByRole("option", { name: "Release checks", exact: true }).click();
      await expect(share).toBeEnabled();
      await share.click();
      const revoke = panel.getByRole("button", { name: "Revoke", exact: true });
      await expect(revoke).toBeEnabled();
      expect(await client.manageHostInstructions({ action: "list" })).toMatchObject({
        hostPolicies: [],
        summaryGrants: [{ sourceId: readerId, workspaceId: workspace.id }],
      });
      const screenshot = await panel.screenshot({
        animations: "disabled",
        path: testInfo.outputPath("host-activity-summary.png"),
      });
      await testInfo.attach("Shared activity summary", {
        body: screenshot,
        contentType: "image/png",
      });
      await revoke.click();
      await expect(revoke).toHaveCount(0);
      expect((await client.manageHostInstructions({ action: "list" })).summaryGrants).toEqual([]);
    } finally {
      await client.close();
      await receiver.close();
    }
  });

  test("shows when the sending daemon lacks host instruction support", async ({ page }) => {
    const serverId = getServerId();
    const sender = await startIsolatedHostDaemon("srv_e2e_instruction_sender");
    try {
      await omitHostInstructionCapability(page, String(sender.port));
      await seedSavedSettingsHosts(page, [
        { serverId, label: TEST_HOST_LABEL, endpoint: `127.0.0.1:${getE2EDaemonPort()}` },
        { serverId: sender.serverId, label: "Minibox", endpoint: `127.0.0.1:${sender.port}` },
      ]);
      await page.reload();
      await openSettings(page);
      await openSettingsHost(page, serverId);
      await openHostSection(page, serverId, "devices");

      const instructions = page.getByTestId("host-instructions-section");
      await instructions.getByTestId("host-instruction-source").click();
      await page.getByRole("option", { name: "Minibox", exact: true }).click();
      await expect(instructions.getByText(`Minibox → ${TEST_HOST_LABEL}`)).toBeVisible();
      await expect(
        instructions.getByText(/The daemon on Minibox does not support host instructions/),
      ).toBeVisible();
      await expect(
        instructions.getByRole("button", { name: "Save instruction policy" }),
      ).toBeDisabled();
    } finally {
      await sender.close();
    }
  });

  test("a failed remote daemon update remains visible in the host UI", async ({
    page,
    outdatedDaemon,
  }) => {
    await seedSavedSettingsHosts(page, [outdatedDaemon]);
    await page.reload();
    await openSettings(page);
    await openSettingsHost(page, outdatedDaemon.serverId);
    await openHostSection(page, outdatedDaemon.serverId, "daemon");

    page.once("dialog", (dialog) => dialog.accept());
    const updateButton = page.getByTestId("host-page-update-button");
    await updateButton.click();

    await expect(
      updateButton.filter({ hasText: /Preparing update|Downloading packages|Installing/ }),
    ).toBeDisabled();

    const updateFailure = page.getByTestId("host-page-update-error");
    await expect(updateFailure).toBeVisible();
    await expect(updateFailure).toContainText("Update failed");
    await expect(updateFailure).toContainText("Failed to update the daemon:");
    await expect(updateButton).toBeEnabled();
  });

  test("a saved host rejected for its password reconnects in place from its settings page", async ({
    page,
  }) => {
    const password = "e2e host password";
    const daemon = await startIsolatedHostDaemon("srv_e2e_password_host", {
      environment: { ...process.env, PASEO_PASSWORD: password },
    });
    try {
      await seedSavedSettingsHosts(page, [
        {
          serverId: getServerId(),
          label: TEST_HOST_LABEL,
          endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
        },
        {
          serverId: daemon.serverId,
          label: "Password host",
          endpoint: `127.0.0.1:${daemon.port}`,
        },
      ]);
      await page.reload();
      await openSettings(page);

      await test.step("background refusal stays quiet until the host page is opened", async () => {
        await expectNoHostRefusalSheet(page);
        await openClientHostSettings(page, daemon.serverId);
        await expectHostRefusalSheet(page, {
          title: "Password required",
          hostLabel: "Password host",
        });
      });

      await test.step("dismissing leaves an inline password prompt that reopens the sheet", async () => {
        await dismissHostRefusalSheet(page);
        await selectSettingsHost(page, daemon.serverId);
        await openHostSection(page, daemon.serverId, "devices");
        await expectHostPasswordRefusalInline(page, "Password required");
        await reopenHostPasswordRefusalSheet(page);
      });

      await test.step("a wrong password stays inline and the right password brings the host online", async () => {
        await submitHostRefusalPassword(page, "wrong password");
        await expectHostRefusalPasswordError(page, "Incorrect password");
        await submitHostRefusalPassword(page, password);
        await expectNoHostRefusalSheet(page);
        await expect(page.getByTestId("host-connection-error")).toHaveCount(0);
        await selectSettingsHost(page, daemon.serverId);
        await openHostSection(page, daemon.serverId, "daemon");
        await expectHostOnlineWithoutError(page);
      });
    } finally {
      await daemon.close();
    }
  });

  test("idle agent release changes live on one host and stays saved without restarting", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const primaryServerId = getServerId();
    const daemon = await startIsolatedHostDaemon("srv_e2e_idle_agent_release");
    const client = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "idle-release-settings",
      port: daemon.port,
    });
    const originalPid = (await client.getDaemonStatus()).pid;
    const expectLiveSavedSetting = async (enabled: boolean) => {
      const saved = JSON.parse(await readFile(path.join(daemon.paseoHome, "config.json"), "utf8"));
      expect(saved.agents.idleRuntimeCleanup).toBe(enabled);
      expect((await client.getDaemonConfig()).config.idleRuntimeCleanup).toBe(enabled);
      expect((await client.reloadDaemonConfig()).restartRequiredPaths).toEqual([]);
      expect((await client.getDaemonStatus()).pid).toBe(originalPid);
    };
    const hosts = [
      {
        serverId: primaryServerId,
        label: TEST_HOST_LABEL,
        endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
      },
      {
        serverId: daemon.serverId,
        label: "Idle release host",
        endpoint: `127.0.0.1:${daemon.port}`,
      },
    ];
    const openHostAgentsInFreshApp = async (serverId: string) => {
      await seedSavedSettingsHosts(page, hosts);
      await page.reload();
      await openSettings(page);
      await selectSettingsHost(page, serverId);
      await openHostSection(page, serverId, "daemon");
    };
    try {
      await test.step("idle agent release starts on and turns off", async () => {
        await openHostAgentsInFreshApp(daemon.serverId);
        await expectIdleAgentRelease(page, true);
        await setIdleAgentRelease(page, false);
        await expectLiveSavedSetting(false);
      });

      await test.step("a fresh app reads the saved setting from the same running host", async () => {
        await openHostAgentsInFreshApp(daemon.serverId);
        await expectIdleAgentRelease(page, false);
        await expectLiveSavedSetting(false);
        await setIdleAgentRelease(page, true);
        await expectLiveSavedSetting(true);
        await setIdleAgentRelease(page, false);
      });

      await test.step("other hosts keep their own setting", async () => {
        await selectSettingsHost(page, primaryServerId);
        await openHostSection(page, primaryServerId, "daemon");
        await expectIdleAgentRelease(page, true);
        await expectLiveSavedSetting(false);
      });
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  test("a failed idle release save stays visible and retry applies it live", async ({ page }) => {
    const daemon = await startIsolatedHostDaemon("srv_e2e_idle_release_failure");
    const configPath = path.join(daemon.paseoHome, "config.json");
    try {
      await seedSavedSettingsHosts(page, [
        { serverId: daemon.serverId, label: "Failure host", endpoint: `127.0.0.1:${daemon.port}` },
      ]);
      await page.reload();
      await openSettings(page);
      await openHostSection(page, daemon.serverId, "daemon");
      await expectIdleAgentRelease(page, true);
      // A real filesystem failure, with the daemon and RPC path intact.
      await rename(configPath, `${configPath}.saved`);
      await mkdir(configPath);
      await page.getByRole("switch", { name: "Release idle agents" }).click();
      await expect(page.getByTestId("host-page-idle-runtime-cleanup-error")).toContainText(
        "Failed to read",
      );
      await expectIdleAgentRelease(page, true);
      await rm(configPath, { recursive: true });
      await rename(`${configPath}.saved`, configPath);
      await setIdleAgentRelease(page, false);
      await expect(page.getByTestId("host-page-idle-runtime-cleanup-error")).toHaveCount(0);
    } finally {
      await daemon.close();
    }
  });

  test("navigating to /settings/hosts/[serverId] redirects to the daemon section", async ({
    page,
  }) => {
    const serverId = getServerId();

    await gotoAppShell(page);
    await page.goto(`/settings/hosts/${encodeURIComponent(serverId)}`);

    await expectHostPageVisible(page, serverId);
    await expectSettingsHeader(page, "Daemon");
    await expectHostActionCards(page, serverId);
    await expectHostLabelDisplayed(page);
  });
});

test.describe("provider page from its URL", () => {
  test("loads a provider's page on a cold visit", async ({ page }) => {
    await gotoAppShell(page);
    await gotoProviderPage(page, getServerId(), "claude");
    await expectProviderPageLoaded(page, "Claude");
  });

  test("says a provider the host doesn't have isn't on this host", async ({ page }) => {
    await gotoAppShell(page);
    await gotoProviderPage(page, getServerId(), "not-a-provider");
    await expectProviderNotOnHost(page);
  });
});

test("restart recovery defaults off and persists opt-in and custom prompt", async ({ page }) => {
  const serverId = getServerId();
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsHost(page, serverId);
  await openHostSection(page, serverId, "daemon");
  await expectRestartRecoveryEnabled(page, false);
  await setRestartRecoveryEnabled(page, true);
  await page.reload();
  await expectRestartRecoveryEnabled(page, true);
  await expectRestartRecoveryPrompt(page, "Resume working.");
  await editRestartRecoveryPrompt(page, "Continue the interrupted work.");
  await setRestartRecoveryEnabled(page, false);
  await page.reload();
  await expectRestartRecoveryEnabled(page, false);
  await setRestartRecoveryEnabled(page, true);
  await expectRestartRecoveryPrompt(page, "Continue the interrupted work.");
  await editRestartRecoveryPrompt(page, "Resume working.");
});

test("sidebar Add host preserves its caller and stays closed after theme changes", async ({
  page,
}) => {
  await gotoAppShell(page);
  await expect(page).toHaveURL(/\/new(?:\?|$)/);
  const originalUrl = page.url();
  await openSidebarAddHost(page);
  await expect(page).toHaveURL(originalUrl);
  await closeAddHostAndChangeTheme(page);
  await expect(page.getByRole("button", { name: "Direct connection", exact: true })).toBeHidden();
  await expect(page).toHaveURL(originalUrl);
});

async function openSidebarAddHost(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Hosts", exact: true }).click();
  await page.getByRole("option", { name: "Add host", exact: true }).click();
  await expect(page.getByRole("button", { name: "Direct connection", exact: true })).toBeVisible();
}

async function closeAddHostAndChangeTheme(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("button", { name: "Direct connection", exact: true })).toBeHidden();
  await page.keyboard.press("Control+Alt+t");
}

test("Add host draws its text fields as bordered inputs", async ({ page }) => {
  await gotoAppShell(page);

  await test.step("the pairing link field", async () => {
    await openSidebarAddHost(page);
    await selectHostConnectionType(page, "relay");
    await expectAddHostFieldDrawnAsInput(page, "pair-link-input");
    await page.getByTestId("pair-link-cancel").click();
  });

  await test.step("the direct connection fields", async () => {
    await selectHostConnectionType(page, "direct");
    await expectAddHostFieldDrawnAsInput(page, "direct-host-input");
    await expectAddHostFieldDrawnAsInput(page, "direct-port-input");
    await expectAddHostFieldDrawnAsInput(page, "direct-password-input");
  });
});

test("Space toggles the focused Use SSL checkbox in the direct host form", async ({ page }) => {
  await gotoAppShell(page);
  await openSidebarAddHost(page);
  await selectHostConnectionType(page, "direct");
  const checkbox = page.getByRole("checkbox", { name: "Use SSL", exact: true });
  const initial = await checkbox.isChecked();
  await checkbox.focus();
  await checkbox.press("Space");
  await expect(checkbox).toBeChecked({ checked: !initial });
  await expect(checkbox).toBeFocused();
  await checkbox.press("Space");
  await expect(checkbox).toBeChecked({ checked: initial });
});

test("sidebar Add host completes without navigating", async ({ page }) => {
  await gotoAppShell(page);
  await expect(page).toHaveURL(/\/new(?:\?|$)/);
  const originalUrl = page.url();
  await openSidebarAddHost(page);
  await connectToTestHost(page);
  await expect(page).toHaveURL(originalUrl);
  await expect(page.getByRole("button", { name: "Hosts", exact: true })).toBeVisible();
});

test("Settings Add host opens the saved host detail", async ({ page }) => {
  await gotoAppShell(page);
  await openSettings(page);
  await addDirectHostFromSettings(page, { host: "127.0.0.1", port: Number(getE2EDaemonPort()) });
  await expect(page.getByTestId("host-page-connections-card")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/settings/device-hosts/${getServerId()}$`));
});

test("New workspace Add host preserves the prompt after connecting", async ({ page }) => {
  await gotoAppShell(page);
  await openGlobalNewWorkspaceComposer(page);
  await fillNewWorkspaceDraft(page, "Keep this unfinished prompt while I add a host.");
  const originalUrl = page.url();
  await openNewWorkspaceAddHost(page);
  await expect(page).toHaveURL(originalUrl);
  await connectToTestHost(page);
  await expect(page).toHaveURL(originalUrl);
  await expectNewWorkspaceDraft(page, "Keep this unfinished prompt while I add a host.");
});

async function openNewWorkspaceAddHost(page: import("@playwright/test").Page) {
  await page.getByTestId("host-picker-trigger").click();
  await page.getByRole("option", { name: "Add host", exact: true }).click();
}

async function connectToTestHost(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Direct connection", exact: true }).click();
  await page.getByRole("textbox", { name: "Host", exact: true }).fill("127.0.0.1");
  await page.getByRole("textbox", { name: "Port", exact: true }).fill(String(getE2EDaemonPort()));
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByTestId("add-host-modal")).toBeHidden({ timeout: 30_000 });
}

test.describe("Settings host page on a wide touch screen", () => {
  test.use({ viewport: { width: 1400, height: 480 }, hasTouch: true, isMobile: true });

  test("an info tip opened by a tap closes when the pane scrolls or another spot is tapped", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());

    const infoTip = page
      .getByTestId("host-page-idle-runtime-cleanup-card")
      .getByRole("button", { name: /^About / });
    await infoTip.scrollIntoViewIfNeeded();
    await infoTip.tap();
    await expect(page.getByRole("tooltip")).toBeVisible();

    await infoTip.evaluate((element) => {
      for (let node = element.parentElement; node; node = node.parentElement) {
        if (
          node.scrollHeight > node.clientHeight &&
          getComputedStyle(node).overflowY !== "visible"
        ) {
          node.scrollTop += 40;
          return;
        }
      }
      throw new Error("The settings pane has nothing to scroll");
    });
    await expect(page.getByRole("tooltip")).toHaveCount(0);

    await infoTip.tap();
    await expect(page.getByRole("tooltip")).toBeVisible();
    await page.getByTestId("host-page-identity").tap();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  });
});
