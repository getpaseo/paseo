import { describe, expect, it } from "vitest";
import {
  availableCommandCenterTabs,
  resolveCommandCenterTab,
  rotateCommandCenterTab,
  type CommandCenterTab,
} from "./tabs";

const TABS = availableCommandCenterTabs();

function walk(available: readonly CommandCenterTab[], direction: "next" | "previous") {
  const walked: CommandCenterTab[] = ["all"];
  for (let step = 0; step < available.length; step += 1) {
    walked.push(rotateCommandCenterTab(walked[walked.length - 1], direction, available));
  }
  return walked;
}

describe("command center tabs", () => {
  it("walks All, Workspaces, Projects, Archived, Actions and wraps in both directions", () => {
    expect(TABS).toEqual(["all", "workspaces", "projects", "archived", "actions"]);
    expect(walk(TABS, "next")).toEqual([
      "all",
      "workspaces",
      "projects",
      "archived",
      "actions",
      "all",
    ]);
    expect(walk(TABS, "previous")).toEqual([
      "all",
      "actions",
      "archived",
      "projects",
      "workspaces",
      "all",
    ]);
  });

  it("opens a requested tab only when it is on offer", () => {
    expect(resolveCommandCenterTab("workspaces", TABS)).toBe("workspaces");
    expect(resolveCommandCenterTab("archived", TABS)).toBe("archived");
    expect(resolveCommandCenterTab("actions", TABS)).toBe("actions");
    expect(resolveCommandCenterTab("projects", availableCommandCenterTabs(false))).toBe("all");
  });
});
