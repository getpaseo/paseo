import { test, expect } from "../support/fixtures";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";

// Once a year, so the heartbeat never fires while the test runs.
const NEVER_DURING_TEST = "0 0 1 1 *";

test.describe("Heartbeats in Background work", () => {
  test.describe.configure({ timeout: 120_000 });

  let subject: MockAgentWorkspace | null = null;
  let scheduleId: string | null = null;

  test.afterEach(async () => {
    if (subject && scheduleId) await subject.client.scheduleDelete({ id: scheduleId });
    await subject?.cleanup();
    subject = null;
    scheduleId = null;
  });

  test("an idle agent with only a heartbeat shows no running or waiting mark", async ({ page }) => {
    subject = await seedMockAgentWorkspace({
      repoPrefix: "heartbeat-pill-",
      title: "Heartbeat subject",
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

    // The heartbeat is still listed, so it can be found and stopped...
    const pill = page.getByTestId("background-work");
    await expect(pill).toContainText("1 background task", { timeout: 30_000 });
    // ...but the agent is idle and can be talked to between ticks, so nothing spins.
    await expect(pill.getByTestId("status-ring")).toHaveCount(0);
    await expect(pill.getByTestId("status-waiting-ring")).toHaveCount(0);
    await expect(page.getByLabel("Agent running")).toHaveCount(0);
    await expect(page.getByLabel("Agent waiting")).toHaveCount(0);

    await pill.click();
    const panel = page.getByTestId("background-work-panel");
    await expect(panel).toContainText("Daily probe");
    await expect(panel).toContainText("Heartbeat · Scheduled");
  });
});
