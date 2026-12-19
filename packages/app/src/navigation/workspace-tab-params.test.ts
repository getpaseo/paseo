import { describe, expect, it } from "vitest";
import { parseWorkspaceOpenIntent } from "@/utils/host-routes";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  buildWorkspaceTabParams,
  formatWorkspaceTabIntent,
  readWorkspaceTabIntent,
} from "./workspace-tab-params";

describe("formatWorkspaceTabIntent", () => {
  it.each<[WorkspaceTabTarget, string]>([
    [{ kind: "agent", agentId: "agent-1" }, "agent:agent-1"],
    [{ kind: "terminal", terminalId: "term-1" }, "terminal:term-1"],
  ])("names %o as %s", (target, value) => {
    expect(formatWorkspaceTabIntent(target)).toBe(value);
  });

  it.each<WorkspaceTabTarget>([
    { kind: "agent", agentId: "agent-1" },
    { kind: "terminal", terminalId: "term-1" },
    { kind: "file", path: "/repo/src/app with space.ts" },
  ])("reopens %o through the open-intent parser", (target) => {
    const value = formatWorkspaceTabIntent(target);
    expect(parseWorkspaceOpenIntent(value)).toEqual(target);
  });

  it("drops a file tab's line range, which the open-intent grammar cannot carry", () => {
    expect(
      parseWorkspaceOpenIntent(
        formatWorkspaceTabIntent({ kind: "file", path: "/repo/a.ts", lineStart: 4 }),
      ),
    ).toEqual({ kind: "file", path: "/repo/a.ts" });
  });

  it.each<WorkspaceTabTarget>([
    { kind: "draft", draftId: "draft-1" },
    { kind: "new_tab" },
    { kind: "browser", browserId: "browser-1" },
    { kind: "changes_tree" },
    { kind: "setup", workspaceId: "workspace-a" },
  ])("does not name %o", (target) => {
    expect(formatWorkspaceTabIntent(target)).toBeNull();
  });
});

describe("workspace tab params", () => {
  it.each<WorkspaceTabTarget>([
    { kind: "agent", agentId: "agent-1" },
    { kind: "terminal", terminalId: "term-1" },
    { kind: "file", path: "/repo/src/app with space.ts" },
  ])("round-trips %o through route params", (target) => {
    const intent = formatWorkspaceTabIntent(target);
    expect(readWorkspaceTabIntent(buildWorkspaceTabParams(intent))).toBe(intent);
  });

  it("names one kind and clears the others", () => {
    expect(buildWorkspaceTabParams("terminal:term-1")).toEqual({
      agent: undefined,
      terminal: "term-1",
      file: undefined,
    });
  });

  it("clears every kind for a tab a link can't name", () => {
    expect(buildWorkspaceTabParams(null)).toEqual({
      agent: undefined,
      terminal: undefined,
      file: undefined,
    });
  });

  it("ignores params that name no tab", () => {
    expect(readWorkspaceTabIntent({ serverId: "srv", workspaceId: "wks", agent: " " })).toBeNull();
  });
});
