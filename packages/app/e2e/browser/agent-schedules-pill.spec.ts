import { test, expect } from "../support/fixtures";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";

// Once a year, so the schedule never fires on its own while the test runs.
const NEVER_DURING_TEST = "0 0 1 1 *";

test.describe("An agent's schedules", () => {
  test.describe.configure({ timeout: 120_000 });

  let subject: MockAgentWorkspace | null = null;
  let scheduleId: string | null = null;

  test.afterEach(async () => {
    if (subject && scheduleId) await subject.client.scheduleDelete({ id: scheduleId });
    await subject?.cleanup();
    subject = null;
    scheduleId = null;
  });

  test("show in their own pill with the next run, not as running background work", async ({
    page,
  }) => {
    subject = await seedMockAgentWorkspace({
      repoPrefix: "agent-schedules-",
      title: "Scheduled subject",
      initialPrompt: "Finish this turn.",
    });
    await subject.client.waitForFinish(subject.agentId, 20_000);
    const created = await subject.client.scheduleCreate({
      name: "Daily probe",
      prompt: "Check upstream.",
      cadence: { type: "cron", expression: NEVER_DURING_TEST },
      target: { type: "agent", agentId: subject.agentId },
    });
    expect(created.error).toBeNull();
    scheduleId = created.schedule?.id ?? null;

    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });

    const schedules = page.getByTestId("agent-schedules");
    await expect(schedules).toContainText("1 schedule · next", { timeout: 30_000 });
    // The agent is idle between runs: nothing spins, and nothing is listed as background work.
    await expect(schedules.getByTestId("status-ring")).toHaveCount(0);
    await expect(page.getByTestId("background-work")).toHaveCount(0);
    await expect(page.getByLabel("Agent running")).toHaveCount(0);

    await schedules.click();
    const row = page.getByTestId(`agent-schedule-${scheduleId}`);
    const panel = page.getByTestId("agent-schedules-panel");
    await expect(row).toContainText("Daily probe");
    await expect(panel.getByRole("button", { name: "Run now Daily probe" })).toBeVisible();

    // Pausing keeps the schedule; it can be resumed in place.
    await panel.getByRole("button", { name: "Pause Daily probe" }).click();
    await expect(row).toContainText("Paused");
    await expect(panel.getByRole("button", { name: "Run now Daily probe" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Resume Daily probe" }).click();
    await expect(row).toContainText("next");
  });
});
