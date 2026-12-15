import type { Page } from "@playwright/test";
import { test as base, expect } from "../support/fixtures";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { expectOpenTabCount } from "../support/helpers/sheet";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  delayBrowserAgentCreatedStatus,
  openNewWorkspaceComposer,
  submitNewWorkspacePrompt,
} from "../support/helpers/new-workspace";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  expectReconnectingToastGone,
  waitForSidebarHydration,
} from "../support/helpers/workspace-ui";
import { getServerId } from "../support/helpers/server-id";
import {
  closeMobileAgentSidebar,
  openMobileAgentSidebar,
  openWorkspaceSidebarKebab,
} from "../support/helpers/sidebar";

interface FinishedWorkspaces {
  subject: MockAgentWorkspace;
  other: MockAgentWorkspace;
}

const test = base.extend<{ workspaces: FinishedWorkspaces }>({
  workspaces: async ({ browserName: _browserName }, provide) => {
    const seeded: MockAgentWorkspace[] = [];
    async function finishedWorkspace(title: string) {
      const workspace = await seedMockAgentWorkspace({
        repoPrefix: "workspace-mark-unread-",
        title,
        initialPrompt: "Finish this turn.",
      });
      seeded.push(workspace);
      await workspace.client.waitForFinish(workspace.agentId, 20_000);
      await workspace.client.clearWorkspaceAttention(workspace.workspaceId);
      return workspace;
    }
    try {
      await provide({
        subject: await finishedWorkspace("Unread subject"),
        other: await finishedWorkspace("Other workspace"),
      });
    } finally {
      for (const workspace of seeded) await workspace.cleanup();
    }
  },
});

function workspaceRow(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);
}

async function openWorkspace(page: Page, workspaceId: string) {
  await workspaceRow(page, workspaceId).click();
  await expect(page).toHaveURL(new RegExp(`/workspace/${workspaceId}`));
}

async function chooseReadAction(page: Page, workspaceId: string, label: string) {
  await openWorkspaceSidebarKebab(page, workspaceId);
  const item = page.getByRole("menuitem", { name: label, exact: true });
  await expect(item).toBeVisible();
  await item.click();
}

async function markAsUnread(page: Page, workspaceId: string) {
  await chooseReadAction(page, workspaceId, "Mark as unread");
  await expectStatus(page, workspaceId, "attention");
}

async function markAsRead(page: Page, workspaceId: string) {
  await chooseReadAction(page, workspaceId, "Mark as read");
  await expectStatus(page, workspaceId, "done");
}

async function expectStatus(page: Page, workspaceId: string, status: "done" | "attention") {
  await expect(
    workspaceRow(page, workspaceId).getByTestId(`workspace-status-indicator-${status}`),
  ).toBeVisible();
}

async function markBackgroundWorkspaceAndReopen(page: Page, workspaceId: string) {
  await test.step("background workspace gains green dot and clears when clicked", async () => {
    await markAsUnread(page, workspaceId);
    await openWorkspace(page, workspaceId);
    await expectStatus(page, workspaceId, "done");
  });
}

async function leaveMarkedWorkspaceAndRead(page: Page, { subject, other }: FinishedWorkspaces) {
  await test.step("leaving preserves manual unread until Mark as read", async () => {
    await markAsUnread(page, subject.workspaceId);
    await openWorkspace(page, other.workspaceId);
    await markAsRead(page, subject.workspaceId);
    await openWorkspace(page, subject.workspaceId);
  });
}

async function leaveMarkedWorkspaceAndReopen(page: Page, { subject, other }: FinishedWorkspaces) {
  await test.step("leaving preserves manual unread until reopening", async () => {
    await markAsUnread(page, subject.workspaceId);
    await openWorkspace(page, other.workspaceId);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspace(page, subject.workspaceId);
    await expectStatus(page, subject.workspaceId, "done");
  });
}

async function completeTurnAndLeave(page: Page, { subject, other }: FinishedWorkspaces) {
  await test.step("ordinary completion stays unread on departure and clears on return", async () => {
    await subject.client.sendAgentMessage(subject.agentId, "Finish another turn.");
    await subject.client.waitForFinish(subject.agentId, 20_000);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspace(page, other.workspaceId);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspace(page, subject.workspaceId);
    await expectStatus(page, subject.workspaceId, "done");
  });
}

async function openWorkspaceOnCompact(page: Page, workspaceId: string) {
  await openWorkspace(page, workspaceId);
  await openMobileAgentSidebar(page);
}

async function leaveMarkedWorkspaceAndReadOnCompact(
  page: Page,
  { subject, other }: FinishedWorkspaces,
) {
  await test.step("leaving preserves manual unread until Mark as read", async () => {
    await markAsUnread(page, subject.workspaceId);
    await openWorkspaceOnCompact(page, other.workspaceId);
    await markAsRead(page, subject.workspaceId);
    await openWorkspaceOnCompact(page, subject.workspaceId);
  });
}

async function leaveMarkedWorkspaceAndReopenOnCompact(
  page: Page,
  { subject, other }: FinishedWorkspaces,
) {
  await test.step("leaving preserves manual unread until reopening", async () => {
    await markAsUnread(page, subject.workspaceId);
    await openWorkspaceOnCompact(page, other.workspaceId);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspaceOnCompact(page, subject.workspaceId);
    await expectStatus(page, subject.workspaceId, "done");
  });
}

async function completeTurnAndLeaveOnCompact(page: Page, { subject, other }: FinishedWorkspaces) {
  await test.step("ordinary completion stays unread on departure and clears on return", async () => {
    await closeMobileAgentSidebar(page);
    await subject.client.sendAgentMessage(subject.agentId, "Finish another turn.");
    await subject.client.waitForFinish(subject.agentId, 20_000);
    await openMobileAgentSidebar(page);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspaceOnCompact(page, other.workspaceId);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspaceOnCompact(page, subject.workspaceId);
    await expectStatus(page, subject.workspaceId, "done");
  });
}

async function markBackgroundWorkspaceAndRead(page: Page, workspaceId: string) {
  await test.step("explicit Mark as read clears a background workspace", async () => {
    await markAsUnread(page, workspaceId);
    await markAsRead(page, workspaceId);
  });
}

async function expectSelectedAgent(page: Page, agentId: string) {
  await expect(page.getByTestId(`workspace-tab-agent_${agentId}`).first()).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

async function addFinishedAgent(workspace: MockAgentWorkspace) {
  return workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.cwd,
    workspaceId: workspace.workspaceId,
    title: "Newest agent",
    modeId: "load-test",
    model: "e2e-fast-stream",
  });
}

async function openCompactWorkspace(page: Page, workspace: MockAgentWorkspace) {
  await page.setViewportSize({ width: 390, height: 844 });
  await openAgentRoute(page, workspace);
  await expect(page.getByText("Finish this turn.", { exact: true })).toBeVisible();
  await openMobileAgentSidebar(page);
}

async function markUnreadThenResumeChat(page: Page, workspaceId: string) {
  await test.step("interacting with the visible chat clears manual unread", async () => {
    await markAsUnread(page, workspaceId);
    await closeMobileAgentSidebar(page);
    await page.getByRole("textbox", { name: "Message agent..." }).click();
    await openMobileAgentSidebar(page);
    await expectStatus(page, workspaceId, "done");
  });
}

test("manual unread survives departure and clears on reopening and ordinary completion survives departure", async ({
  page,
  workspaces,
}) => {
  await openAgentRoute(page, workspaces.subject);
  await expect(page.getByText("Finish this turn.", { exact: true })).toBeVisible();
  await openWorkspace(page, workspaces.other.workspaceId);
  await markBackgroundWorkspaceAndReopen(page, workspaces.subject.workspaceId);
  await leaveMarkedWorkspaceAndRead(page, workspaces);
  await leaveMarkedWorkspaceAndReopen(page, workspaces);
  await completeTurnAndLeave(page, workspaces);
  await markBackgroundWorkspaceAndRead(page, workspaces.subject.workspaceId);
});

test("clicking a multi-agent workspace preserves its selected agent and leaves the other unread", async ({
  page,
  workspaces,
}) => {
  await openAgentRoute(page, workspaces.subject);
  await expect(page.getByText("Finish this turn.", { exact: true })).toBeVisible();
  await expectSelectedAgent(page, workspaces.subject.agentId);
  await openWorkspace(page, workspaces.other.workspaceId);
  await addFinishedAgent(workspaces.subject);
  await markAsUnread(page, workspaces.subject.workspaceId);
  await openWorkspace(page, workspaces.subject.workspaceId);
  await expectSelectedAgent(page, workspaces.subject.agentId);
  await expectStatus(page, workspaces.subject.workspaceId, "attention");
});

test("manual unread survives leaving the current workspace on compact layout", async ({
  page,
  workspaces,
}) => {
  await openCompactWorkspace(page, workspaces.subject);
  await leaveMarkedWorkspaceAndReadOnCompact(page, workspaces);
  await leaveMarkedWorkspaceAndReopenOnCompact(page, workspaces);
  await markUnreadThenResumeChat(page, workspaces.subject.workspaceId);
  await completeTurnAndLeaveOnCompact(page, workspaces);
});

for (const [layout, width] of [
  ["compact", 390],
  ["wide", 1280],
] as const) {
  base(
    `the ${layout} workspace header hides Mark as unread while initial agent creation is pending`,
    async ({ page }, testInfo) => {
      const project = await seedWorkspace({ repoPrefix: "pending-first-agent-" });
      const delay = await delayBrowserAgentCreatedStatus(page);
      try {
        const knownIds = new Set(
          (await project.client.fetchWorkspaces()).entries.map(({ id }) => id),
        );
        await gotoAppShell(page);
        await waitForSidebarHydration(page);
        await openNewWorkspaceComposer(page, project);
        await submitNewWorkspacePrompt(page, "Prepare the release checklist.");
        await delay.waitForDelayedCreatedStatus();

        const { entries } = await project.client.fetchWorkspaces();
        const workspace = entries.find(({ id }) => !knownIds.has(id));
        if (!workspace) throw new Error("The daemon did not create a workspace");
        const menuButton = page.getByRole("button", { name: "Workspace actions", exact: true });
        await expect(page).toHaveURL(new RegExp(`/workspace/${workspace.id}`));

        // Let the host publish a done workspace while the client still awaits creation.
        const agents = await project.client.fetchAgents({ scope: "active" });
        const initialAgent = agents.entries.find(
          ({ agent }) => agent.workspaceId === workspace.id,
        )?.agent;
        if (!initialAgent)
          throw new Error("The daemon did not create the workspace's initial agent");
        await project.client.waitForFinish(initialAgent.id, 20_000);
        await project.client.clearWorkspaceAttention(workspace.id);
        const title = "Release Checklist";
        await project.client.setWorkspaceTitle(workspace.id, title);
        await expect(
          page.getByTestId("workspace-header-title").filter({ visible: true }),
        ).toHaveText(title);

        await page.setViewportSize({ width, height: 900 });
        await menuButton.click();
        const archive = page.getByRole("menuitem", { name: "Archive workspace", exact: true });
        await expect(archive).toBeInViewport();
        const markUnread = page.getByRole("menuitem", { name: "Mark as unread", exact: true });
        await expect(markUnread).toHaveCount(0);
        if (layout === "compact") {
          await expect(page.getByTestId("workspace-header-reopen-closed-tab")).toBeVisible();
        }
        await expect
          .poll(() =>
            archive.evaluate((item) => {
              for (let node: Element | null = item; node; node = node.parentElement) {
                if (Number(getComputedStyle(node).opacity) < 1) return false;
              }
              return true;
            }),
          )
          .toBe(true);
        const clip = layout === "wide" ? { x: 310, y: 0, width: 790, height: 380 } : undefined;
        await page.screenshot({
          path: testInfo.outputPath(`${layout}-initial-agent-pending.png`),
          animations: "disabled",
          clip,
        });
        delay.release();
        await expect(markUnread).toBeInViewport();
        await page.screenshot({
          path: testInfo.outputPath(`${layout}-initial-agent-settled.png`),
          animations: "disabled",
          clip,
        });
      } finally {
        delay.release();
        await project.cleanup();
      }
    },
  );

  test(`the ${layout} workspace header toggles read state`, async ({
    page,
    workspaces: { subject },
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await openAgentRoute(page, subject);
    const workspaceActions = page.getByRole("button", { name: "Workspace actions", exact: true });
    const readHostStatus = async () => {
      const { entries } = await subject.client.fetchWorkspaces();
      return entries.find((entry) => entry.id === subject.workspaceId)?.status;
    };

    await workspaceActions.click();
    await page.getByRole("menuitem", { name: "Mark as unread", exact: true }).click();
    await expect.poll(readHostStatus).toBe("attention");

    await workspaceActions.click();
    await page.getByRole("menuitem", { name: "Mark as read", exact: true }).click();
    await expect.poll(readHostStatus).toBe("done");
  });
}

async function reopenWorkspaceAfterBackgroundTurn(page: Page, workspace: MockAgentWorkspace) {
  const route = page.url();
  // End this app session before the turn, so its cached transcript cannot contain the new prompt.
  await page.goto("about:blank");
  await workspace.client.sendAgentMessage(
    workspace.agentId,
    "A turn completed while the app was closed.",
  );
  await workspace.client.waitForFinish(workspace.agentId, 20_000);
  // Reopen the ordinary workspace route, without an agent open intent that would repair focus.
  await page.goto(route);
  await expect(page.getByRole("button", { name: /Switch tabs/ })).toBeVisible();
}

async function expectRestoredCompactChat(page: Page) {
  await expectOpenTabCount(page, 1);
  await expect(
    page.getByText("A turn completed while the app was closed.", { exact: true }),
  ).toBeVisible();
}

test("reopening a marked unread workspace restores only its agent tab and current history on compact layout", async ({
  page,
  workspaces,
}) => {
  test.setTimeout(120_000);
  await test.step("open a finished chat with one main tab", async () => {
    await openCompactWorkspace(page, workspaces.subject);
    await closeMobileAgentSidebar(page);
    await expectOpenTabCount(page, 1);
    await expect(page.getByText("Finish this turn.", { exact: true })).toBeVisible();
  });
  await test.step("mark the current workspace unread, then close and reopen the app", async () => {
    await openMobileAgentSidebar(page);
    await markAsUnread(page, workspaces.subject.workspaceId);
    await reopenWorkspaceAfterBackgroundTurn(page, workspaces.subject);
  });
  await test.step("restore the main tab without Explorer entries and load its latest history", async () => {
    await expectRestoredCompactChat(page);
  });
});

test("clicking the already focused timeline acknowledges a new completion", async ({
  page,
  workspaces,
}) => {
  await openAgentRoute(page, workspaces.subject);
  await expect(page.getByText("Finish this turn.", { exact: true })).toBeVisible();
  await workspaces.subject.client.sendAgentMessage(
    workspaces.subject.agentId,
    "Finish another turn.",
  );
  await workspaces.subject.client.waitForFinish(workspaces.subject.agentId, 20_000);
  await expectStatus(page, workspaces.subject.workspaceId, "attention");
  await page.getByText("Finish another turn.", { exact: true }).click();
  await expectStatus(page, workspaces.subject.workspaceId, "done");
});

async function reconnectWithoutInteracting(
  page: Page,
  gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>,
) {
  await gate.drop();
  await gate.waitForBlockedConnection();
  gate.restore();
  await expectReconnectingToastGone(page);
  await expect(page.getByRole("alert").filter({ hasText: "Updating messages" })).toHaveCount(0);
}

test("reconnecting a focused chat preserves its unread completion until another click", async ({
  page,
  workspaces,
}) => {
  const gate = await installDaemonWebSocketGate(page);
  await openAgentRoute(page, workspaces.subject);
  await expect(page.getByText("Finish this turn.", { exact: true })).toBeVisible();
  await workspaces.subject.client.sendAgentMessage(
    workspaces.subject.agentId,
    "Unread across reconnect.",
  );
  await workspaces.subject.client.waitForFinish(workspaces.subject.agentId, 20_000);
  await expectStatus(page, workspaces.subject.workspaceId, "attention");
  await reconnectWithoutInteracting(page, gate);
  await expectStatus(page, workspaces.subject.workspaceId, "attention");
  await page.getByText("Unread across reconnect.", { exact: true }).click();
  await expectStatus(page, workspaces.subject.workspaceId, "done");
});

test("a cached read chat acknowledges a completion that arrived while the app was closed", async ({
  page,
  workspaces,
}) => {
  await openCompactWorkspace(page, workspaces.subject);
  await expectStatus(page, workspaces.subject.workspaceId, "done");
  await closeMobileAgentSidebar(page);
  await reopenWorkspaceAfterBackgroundTurn(page, workspaces.subject);
  await expectRestoredCompactChat(page);
  await openMobileAgentSidebar(page);
  await expectStatus(page, workspaces.subject.workspaceId, "done");
});

async function switchToFrench(page: Page) {
  await openSettings(page);
  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.getByRole("menuitem", { name: "Français - French", exact: true }).click();
  await expect(page.getByText("Langue", { exact: true }).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page).not.toHaveURL(/\/settings(\/|$)/);
}

test("workspace read actions follow the selected language", async ({ page, workspaces }) => {
  const { subject, other } = workspaces;
  await openAgentRoute(page, other);
  await switchToFrench(page);

  await chooseReadAction(page, subject.workspaceId, "Marquer comme non lu");
  await expectStatus(page, subject.workspaceId, "attention");
  await chooseReadAction(page, subject.workspaceId, "Marquer comme lu");
  await expectStatus(page, subject.workspaceId, "done");
});
