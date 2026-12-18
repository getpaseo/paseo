import type { WorkspaceSetupSnapshot } from "@getpaseo/protocol/messages";
import { expect, test } from "vitest";
import { WorkspaceSetupObservation } from "./workspace-setup-observation.js";

const failedSetup: WorkspaceSetupSnapshot = {
  status: "failed",
  error: "setup failed",
  detail: {
    type: "worktree_setup",
    worktreePath: "/tmp/repo",
    branchName: "main",
    log: "",
    commands: [],
  },
};

test("a removed workspace keeps no setup snapshot or status", () => {
  const observation = new WorkspaceSetupObservation();
  const statusChanges: boolean[] = [];
  observation.subscribe((_workspaceId, _snapshot, statusChanged) => {
    statusChanges.push(statusChanged);
  });
  observation.publish("ws-1", failedSetup);
  expect(observation.status({ workspaceId: "ws-1" })).toBe("failed");

  observation.remove("ws-1");

  expect(observation.get("ws-1")).toBeUndefined();
  expect(observation.status({ workspaceId: "ws-1" })).toBeNull();
  observation.publish("ws-1", failedSetup);
  expect(statusChanges).toEqual([true, true]);
});
