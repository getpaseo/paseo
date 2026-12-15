import { afterEach, expect, test } from "vitest";
import { HubRelationshipHarness } from "./test-utils/relationship-harness.js";

let hub: HubRelationshipHarness | null = null;

afterEach(async () => {
  await hub?.close();
  hub = null;
});

// A Hub run that restores an archived agent watches the agent, then sends it the prompt. Any live
// `closed` status in that window fails the Hub execution as `agent_interrupted`.
test("sending to an archived agent resumes it once and never reports it closed", async () => {
  const launched = await HubRelationshipHarness.start();
  await launched.beginConnect().result;
  launched.connectLatestSocket();
  hub = launched;

  const created = await hub.requestOrdinary({
    type: "create_agent_request",
    requestId: "create",
    idempotencyKey: "archived-send",
    config: { provider: "codex", cwd: hub.repoRoot() },
  });
  if (created.type !== "status" || created.payload.status !== "agent_created")
    throw new Error("Agent was not created");
  const { agentId } = created.payload;

  await hub.requestOrdinary({ type: "archive_agent_request", requestId: "archive", agentId });
  await hub.requestOrdinary({
    type: "fetch_agents_request",
    requestId: "watch",
    includeBackground: true,
    subscribe: { subscriptionId: "hub-continuation" },
  });
  const before = hub.hubMessages().length;

  const sent = await hub.requestOrdinary({
    type: "send_agent_message_request",
    requestId: "send",
    agentId,
    messageId: "message",
    text: "follow up",
    activeTurnBehavior: "steer",
  });

  expect(sent).toMatchObject({ payload: { accepted: true } });
  const statuses = hub
    .hubMessages()
    .slice(before)
    .flatMap((message) => (message.type === "agent_update" ? [message.payload.agent.status] : []));
  expect(statuses).not.toContain("closed");
  expect(hub.providerResumes()).toBe(1);
});
