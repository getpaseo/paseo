import type { Page } from "@playwright/test";
import type { MockAgentWorkspace } from "./mock-agent";
import { getServerId } from "./server-id";

// Once a year, and never on create: the heartbeat exists for the whole test without firing a turn.
const NEVER_DURING_A_TEST = { type: "cron", expression: "0 0 1 1 *" } as const;

/** Adds a heartbeat on the agent, the way `create_heartbeat` does, and returns its schedule id. */
export async function addHeartbeat(subject: MockAgentWorkspace, name: string): Promise<string> {
  const created = await subject.client.scheduleCreate({
    name,
    prompt: `Check on ${name}`,
    cadence: NEVER_DURING_A_TEST,
    target: { type: "agent", agentId: subject.agentId },
    runOnCreate: false,
  });
  if (!created.schedule) {
    throw new Error(`Failed to create heartbeat ${name}: ${created.error ?? "unknown error"}`);
  }
  return created.schedule.id;
}

export async function pauseHeartbeat(subject: MockAgentWorkspace, id: string): Promise<void> {
  await subject.client.schedulePause({ id });
}

export async function resumeHeartbeat(subject: MockAgentWorkspace, id: string): Promise<void> {
  await subject.client.scheduleResume({ id });
}

export async function deleteHeartbeat(subject: MockAgentWorkspace, id: string): Promise<void> {
  await subject.client.scheduleDelete({ id });
}

export function workspaceHeartbeatCount(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-heartbeat-count-${getServerId()}:${workspaceId}`);
}
