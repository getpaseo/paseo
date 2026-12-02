import { describe, expect, it } from "vitest";
import { readHubTriggerExecution } from "./trigger-execution.js";

const relationship = {
  daemonId: "31d944a1-f157-4e47-a608-9c426702a001",
  origin: "https://hub.example.test",
};
const envelope = {
  daemonId: relationship.daemonId,
  organizationId: "31d944a1-f157-4e47-a608-9c426702a002",
  triggerId: "31d944a1-f157-4e47-a608-9c426702a003",
  executionId: "31d944a1-f157-4e47-a608-9c426702a004",
  runId: "31d944a1-f157-4e47-a608-9c426702a005",
  configurationDigest: "2".repeat(64),
};

describe("Hub trigger launch identity", () => {
  it("binds the envelope to the admitted Hub relationship", () => {
    expect(readHubTriggerExecution(JSON.stringify(envelope), relationship)).toEqual({
      ...envelope,
      kind: "hub-trigger",
      hubOrigin: relationship.origin,
    });
  });

  it("rejects an owner client, malformed data, and a different target", () => {
    expect(readHubTriggerExecution(JSON.stringify(envelope), undefined)).toBeUndefined();
    expect(() => readHubTriggerExecution("invalid", relationship)).toThrow();
    expect(() =>
      readHubTriggerExecution(JSON.stringify(envelope), {
        ...relationship,
        daemonId: "31d944a1-f157-4e47-a608-9c426702a006",
      }),
    ).toThrow();
  });
});
