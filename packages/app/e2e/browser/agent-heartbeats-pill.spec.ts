import { test, expect } from "../support/fixtures";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import {
  expectReconnectingToastGone,
  expectReconnectingToastVisible,
  setTabVisibility,
} from "../support/helpers/workspace-ui";
import { waitForLiveHeartbeatInReplicaCache } from "../support/helpers/replica-cache-storage";

// Once a year, so the heartbeat never fires on its own while the test runs.
const NEVER_DURING_TEST = "0 0 1 1 *";

test.describe("An agent's heartbeats", () => {
  test.describe.configure({ timeout: 120_000 });

  let subject: MockAgentWorkspace | null = null;
  let heartbeatId: string | null = null;

  test.afterEach(async () => {
    if (subject && heartbeatId) await subject.client.scheduleDelete({ id: heartbeatId });
    await subject?.cleanup();
    subject = null;
    heartbeatId = null;
  });

  test("show in their own pill with the next run, not as running background work", async ({
    page,
  }) => {
    subject = await seedMockAgentWorkspace({
      repoPrefix: "agent-heartbeats-",
      title: "Heartbeat subject",
      initialPrompt: "Finish this turn.",
    });
    await subject.client.waitForFinish(subject.agentId, 20_000);
    const connection = await installDaemonWebSocketGate(page);
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });
    await expect(page.getByTestId("composer-track-scroll")).toBeAttached({ timeout: 30_000 });
    const heartbeats = page.getByTestId("agent-heartbeats");
    await expect(heartbeats).toHaveCount(0);

    await test.step("appears when a heartbeat is created with the agent already open", async () => {
      const created = await subject!.client.scheduleCreate({
        name: "Daily probe",
        prompt: "Check upstream.",
        cadence: { type: "cron", expression: NEVER_DURING_TEST },
        target: { type: "agent", agentId: subject!.agentId },
      });
      expect(created.error).toBeNull();
      heartbeatId = created.schedule?.id ?? null;
      await expect(heartbeats).toContainText("1 heartbeat · next");
    });

    await test.step("does not present the idle agent as running anything", async () => {
      await expect(heartbeats.getByTestId("status-ring")).toHaveCount(0);
      await expect(page.getByTestId("background-work")).toHaveCount(0);
      await expect(page.getByLabel("Agent running")).toHaveCount(0);
    });

    await test.step("pauses and resumes in place", async () => {
      await heartbeats.click();
      const panel = page.getByTestId("agent-heartbeats-panel");
      const row = page.getByTestId(`agent-heartbeat-${heartbeatId}`);
      await expect(row).toContainText("Daily probe");
      await panel.getByRole("button", { name: "Pause Daily probe" }).click();
      await expect(row).toContainText("Paused");
      await expect(heartbeats).toContainText("1 heartbeat · Paused");
      await panel.getByRole("button", { name: "Resume Daily probe" }).click();
      await expect(row).toContainText("next");
      await expect(panel.getByRole("button", { name: "Run now Daily probe" })).toBeVisible();
    });

    await test.step("stays on screen while the app reconnects to the host", async () => {
      await connection.drop();
      await connection.waitForBlockedConnection();
      await expectReconnectingToastVisible(page);
      await expect(heartbeats).toContainText("1 heartbeat · next");
      connection.restore();
      await expectReconnectingToastGone(page);
      await expect(heartbeats).toContainText("1 heartbeat · next");
    });

    await test.step("goes away when the heartbeat is deleted elsewhere", async () => {
      await subject!.client.scheduleDelete({ id: heartbeatId! });
      heartbeatId = null;
      await expect(heartbeats).toHaveCount(0);
    });
  });

  test("cached heartbeat renders across an offline reload and clears on reconnect after offline delete", async ({
    page,
  }) => {
    subject = await seedMockAgentWorkspace({
      repoPrefix: "agent-heartbeats-cold-",
      title: "Heartbeat cold start",
      initialPrompt: "Finish this turn.",
    });
    await subject.client.waitForFinish(subject.agentId, 20_000);
    const gate = await installDaemonWebSocketGate(page);
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });
    await expect(page.getByTestId("composer-track-scroll")).toBeAttached({ timeout: 30_000 });
    const heartbeats = page.getByTestId("agent-heartbeats");

    await test.step("create a heartbeat and flush it to IndexedDB", async () => {
      const created = await subject!.client.scheduleCreate({
        name: "Offline probe",
        prompt: "Check status.",
        cadence: { type: "cron", expression: NEVER_DURING_TEST },
        target: { type: "agent", agentId: subject!.agentId },
      });
      expect(created.error).toBeNull();
      heartbeatId = created.schedule?.id ?? null;
      expect(heartbeatId).toBeTruthy();
      await expect(heartbeats).toContainText("1 heartbeat · next");
      await setTabVisibility(page, "hidden");
      await waitForLiveHeartbeatInReplicaCache(page, heartbeatId!);
      await setTabVisibility(page, "visible");
    });

    await test.step("cold reload while offline and verify cached heartbeat pill renders", async () => {
      await gate.drop();
      await page.reload();
      await gate.waitForBlockedConnection();
      await expect(heartbeats).toContainText("1 heartbeat · next", { timeout: 30_000 });
    });

    await test.step("delete heartbeat on daemon while offline, reconnect, and verify pill clears", async () => {
      await subject!.client.scheduleDelete({ id: heartbeatId! });
      heartbeatId = null;
      gate.restore();
      await expectReconnectingToastGone(page);
      await expect(heartbeats).toHaveCount(0, { timeout: 30_000 });
    });
  });
});
