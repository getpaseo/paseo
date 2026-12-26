import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import {
  getOrInstallDaemonWebSocketGate,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import {
  clickNewTerminal,
  gotoWorkspace,
  openNewTabMenuWithShortcut,
} from "../support/helpers/launcher";
import {
  disconnectTerminalHost,
  expectKeptTerminalView,
  expectTerminalReconnected,
  expectTerminalReconnecting,
  rememberTerminalView,
} from "../support/helpers/terminal-disconnect";
import {
  expectTerminalBufferLine,
  TerminalE2EHarness,
  terminalInput,
  terminalTab,
  visibleTerminal,
} from "../support/helpers/terminal-dsl";
import { getTerminalBufferText } from "../support/helpers/terminal-perf";

test.use({
  e2eDaemonConfig: {
    version: 1,
    daemon: {
      terminalProfiles: [
        {
          id: "broken-shell",
          name: "Broken Shell",
          command: "/nonexistent-paseo-terminal-binary",
        },
      ],
    },
  },
});

async function getVisibleTerminalTabIds(page: Page): Promise<string[]> {
  const tabs = page.locator('[data-testid^="workspace-tab-terminal_"]').filter({ visible: true });
  const count = await tabs.count();
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const testId = await tabs.nth(i).getAttribute("data-testid");
    if (testId) {
      ids.push(testId.replace(/^workspace-tab-terminal_/, ""));
    }
  }
  return ids;
}

async function waitForNewTerminalTabId(
  page: Page,
  previousIds: ReadonlySet<string>,
): Promise<string> {
  let createdId = "";
  await expect
    .poll(async () => {
      createdId = (await getVisibleTerminalTabIds(page)).find((id) => !previousIds.has(id)) ?? "";
      return createdId;
    })
    .not.toBe("");
  return createdId;
}

async function expectHostTerminalsExist(
  harness: TerminalE2EHarness,
  terminalIds: readonly string[],
): Promise<void> {
  await expect
    .poll(async () => {
      const ids = await harness.listTerminalIds();
      return terminalIds.every((id) => ids.includes(id));
    })
    .toBe(true);
}

async function waitForTerminalAttached(page: Page): Promise<void> {
  await expect(visibleTerminal(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByTestId("terminal-attach-loading").filter({ visible: true })).toHaveCount(
    0,
    { timeout: 15_000 },
  );
}

async function typeLine(page: Page, line: string): Promise<void> {
  await terminalInput(page).focus();
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
}

async function dispatchTerminalPaste(page: Page, text: string): Promise<void> {
  await terminalInput(page).focus();
  await terminalInput(page).evaluate((textarea, value) => {
    const transfer = new DataTransfer();
    transfer.setData("text/plain", value);
    textarea.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: transfer,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, text);
}

function holdCreateTerminalRequests(gate: DaemonWebSocketGate) {
  return gate.routeClientRequests(
    (request) => (request.type === "create_terminal_request" ? "hold" : null),
    "Held create_terminal_request",
  );
}

async function expectHeldCount(
  route: ReturnType<typeof holdCreateTerminalRequests>,
  count: number,
): Promise<void> {
  await expect.poll(() => route.heldCount()).toBe(count);
}

test.describe("optimistic terminal opening", () => {
  let harness: TerminalE2EHarness;
  let gate: DaemonWebSocketGate;

  test.beforeEach(async ({ page }) => {
    gate = await getOrInstallDaemonWebSocketGate(page);
    harness = await TerminalE2EHarness.create({ tempPrefix: "terminal-optimistic-" });
  });

  test.afterEach(async () => {
    await harness.cleanup();
  });

  test("opens before create resolves, keeps the renderer mounted, queues early typing, blocks early paste, and starts multiple terminals", async ({
    page,
  }) => {
    await gotoWorkspace(page, harness.workspaceId);

    await test.step("Opens a terminal on a fast host without remounting the renderer", async () => {
      const before = new Set(await getVisibleTerminalTabIds(page));
      await clickNewTerminal(page);
      const terminalId = await waitForNewTerminalTabId(page, before);
      expect(terminalId).toMatch(/^trm_[0-9a-f]{16}$/);
      await expect(terminalTab(page, terminalId)).toContainText("Terminal");
      await expect(visibleTerminal(page)).toHaveCount(1);
      await rememberTerminalView(page);
      await waitForTerminalAttached(page);
      await expectKeptTerminalView(page);
      await typeLine(page, "echo FAST_HOST_OK");
      await expectTerminalBufferLine(page, "FAST_HOST_OK");
    });

    await test.step("Holds the same renderer mounted while create is held, flushes early typing in order, and blocks early multiline paste", async () => {
      const createRoute = holdCreateTerminalRequests(gate);
      try {
        const before = new Set(await getVisibleTerminalTabIds(page));
        await clickNewTerminal(page);
        const terminalId = await waitForNewTerminalTabId(page, before);
        expect(terminalId).toMatch(/^trm_[0-9a-f]{16}$/);

        // Tab and terminal surface exist before the host answers create_terminal_request.
        await expect(terminalTab(page, terminalId)).toContainText("Terminal");
        await expect(visibleTerminal(page)).toHaveCount(1);
        await expect(
          page.getByTestId("terminal-attach-loading").filter({ visible: true }),
        ).toBeVisible();
        await createRoute.waitForHeldRequest();

        // Remember the xterm instance while starting, attempt a multiline paste (must be blocked),
        // then type early commands while create is still held.
        await rememberTerminalView(page);
        await dispatchTerminalPaste(page, "echo EARLY_PASTE_MUST_BLOCK\necho SECOND_PASTED_LINE\n");
        await typeLine(page, "echo EARLY_FIRST && echo EARLY_SECOND");

        createRoute.release();
        await waitForTerminalAttached(page);

        // Same xterm instance stays mounted (zero remount), queued keys execute in order,
        // and the startup multiline paste never executed.
        await expectKeptTerminalView(page);
        await expectTerminalBufferLine(page, "EARLY_FIRST");
        await expectTerminalBufferLine(page, "EARLY_SECOND");
        expect(await getTerminalBufferText(page)).not.toContain("EARLY_PASTE_MUST_BLOCK");
      } finally {
        createRoute.remove();
      }
    });

    await test.step("Allows opening multiple terminals in a row while previous creates are in flight", async () => {
      const createRoute = holdCreateTerminalRequests(gate);
      try {
        const before = new Set(await getVisibleTerminalTabIds(page));
        await clickNewTerminal(page);
        const firstId = await waitForNewTerminalTabId(page, before);
        before.add(firstId);

        // Launch button stays enabled and opens a second terminal immediately.
        await clickNewTerminal(page);
        const secondId = await waitForNewTerminalTabId(page, before);
        expect(secondId).not.toBe(firstId);
        expect(secondId).toMatch(/^trm_[0-9a-f]{16}$/);

        await expectHeldCount(createRoute, 2);
        createRoute.release();
        await expectHostTerminalsExist(harness, [firstId, secondId]);
        await waitForTerminalAttached(page);
      } finally {
        createRoute.remove();
      }
    });
  });

  test("shows inline failure with Retry when a terminal fails to start", async ({ page }) => {
    await gotoWorkspace(page, harness.workspaceId);

    await test.step("Launching a broken profile replaces the New tab and shows inline failure", async () => {
      const before = new Set(await getVisibleTerminalTabIds(page));
      await openNewTabMenuWithShortcut(page);
      await page.getByRole("button", { name: "Broken Shell", exact: true }).click();

      const terminalId = await waitForNewTerminalTabId(page, before);
      await expect(terminalTab(page, terminalId)).toContainText("Broken Shell");

      const failedView = page.getByTestId("terminal-start-failed");
      await expect(failedView).toBeVisible({ timeout: 15_000 });
      await expect(failedView).toContainText("Terminal failed to start");
      await expect(failedView.getByRole("button", { name: "Retry", exact: true })).toBeVisible();

      const requestsBeforeRetry = gate.getClientRequests("create_terminal_request").length;

      // Retry re-sends create_terminal_request with the same terminalId.
      const createRoute = holdCreateTerminalRequests(gate);
      try {
        await failedView.getByRole("button", { name: "Retry", exact: true }).click();
        await createRoute.waitForHeldRequest();
        const requestsAfterRetry = gate.getClientRequests("create_terminal_request");
        expect(requestsAfterRetry.length).toBe(requestsBeforeRetry + 1);
        expect((requestsAfterRetry.at(-1) as { terminalId?: unknown }).terminalId).toBe(terminalId);

        createRoute.release();
        await expect(failedView).toBeVisible({ timeout: 15_000 });
      } finally {
        createRoute.remove();
      }
    });
  });

  test("closes a pending terminal without confirmation and kills the PTY once the host answers", async ({
    page,
  }) => {
    await gotoWorkspace(page, harness.workspaceId);
    const createRoute = holdCreateTerminalRequests(gate);

    try {
      const before = new Set(await getVisibleTerminalTabIds(page));
      await clickNewTerminal(page);
      const terminalId = await waitForNewTerminalTabId(page, before);
      await createRoute.waitForHeldRequest();

      // Hover the tab and click its close button while still creating.
      const tab = terminalTab(page, terminalId);
      await tab.hover();
      await page.getByTestId(`workspace-terminal-close-${terminalId}`).click();

      // Tab closes immediately with no "Close terminal?" confirmation dialog.
      await expect(page.getByText("Close terminal?")).toHaveCount(0);
      await expect(terminalTab(page, terminalId)).toHaveCount(0);

      // Once the host answers create_terminal_request, the app kills the unwanted PTY.
      createRoute.release();
      await expect
        .poll(() => gate.getClientRequestCount("kill_terminal_request"), { timeout: 15_000 })
        .toBeGreaterThanOrEqual(1);
      await expect
        .poll(async () => (await harness.listTerminalIds()).includes(terminalId), {
          timeout: 15_000,
        })
        .toBe(false);
    } finally {
      createRoute.remove();
    }
  });

  test("starts offline in Reconnecting state, drops offline typing, and creates on reconnect", async ({
    page,
  }) => {
    await gotoWorkspace(page, harness.workspaceId);
    await disconnectTerminalHost(gate);

    const before = new Set(await getVisibleTerminalTabIds(page));
    await clickNewTerminal(page);
    const terminalId = await waitForNewTerminalTabId(page, before);

    await expect(terminalTab(page, terminalId)).toContainText("Terminal");
    await expectTerminalReconnecting(page);
    await expect(page.getByText("Preparing workspace, opening terminal when ready...")).toHaveCount(
      0,
    );

    // Keys typed while offline must be dropped rather than queued.
    await typeLine(page, "echo OFFLINE_TYPING_MUST_DROP");

    gate.restore();
    await expectTerminalReconnected(page);
    await waitForTerminalAttached(page);

    await typeLine(page, "echo ONLINE_AFTER_RECONNECT");
    await expectTerminalBufferLine(page, "ONLINE_AFTER_RECONNECT");
    expect(await getTerminalBufferText(page)).not.toContain("OFFLINE_TYPING_MUST_DROP");
  });

  test("falls back to wait-then-open when the host does not advertise terminalCreateWithId", async ({
    page,
  }) => {
    gate.setServerMessageTransformer((message) => {
      if (message.type !== "status" || !message.payload || typeof message.payload !== "object") {
        return false;
      }
      const payload = message.payload as {
        status?: unknown;
        features?: Record<string, unknown>;
      };
      if (payload.status !== "server_info" || !payload.features) {
        return false;
      }
      delete payload.features.terminalCreateWithId;
      return true;
    });

    await gotoWorkspace(page, harness.workspaceId);
    const createRoute = holdCreateTerminalRequests(gate);
    try {
      const before = new Set(await getVisibleTerminalTabIds(page));
      await clickNewTerminal(page);
      await createRoute.waitForHeldRequest();

      // Legacy host: no tab opens while create_terminal_request is in flight, and no terminalId is sent.
      expect(await getVisibleTerminalTabIds(page)).toEqual([...before]);
      const sentRequest = gate.getClientRequests("create_terminal_request").at(-1) as {
        terminalId?: unknown;
      };
      expect(sentRequest?.terminalId).toBeUndefined();

      createRoute.release();
      const terminalId = await waitForNewTerminalTabId(page, before);
      await expect(terminalTab(page, terminalId)).toBeVisible();
      await waitForTerminalAttached(page);
      await typeLine(page, "echo LEGACY_FALLBACK_OK");
      await expectTerminalBufferLine(page, "LEGACY_FALLBACK_OK");
    } finally {
      createRoute.remove();
      gate.setServerMessageTransformer(null);
    }
  });
});
