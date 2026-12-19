import { describe, expect, it } from "vitest";
import { resolveBotCompanionPanelAction } from "./bot-companion-panel";

const BASE = {
  workspaceKey: "host:workspace",
  layoutMode: "split-panes",
  openTargets: [],
  openedWorkspaceKeys: new Set<string>(),
};

describe("Bot companion panel resolution", () => {
  it("opens files and diff only once in a split workspace", () => {
    expect(resolveBotCompanionPanelAction({ ...BASE, panel: "files" })).toEqual({
      type: "open-target",
      target: { kind: "files" },
    });
    expect(resolveBotCompanionPanelAction({ ...BASE, panel: "diff" })).toEqual({
      type: "open-target",
      target: { kind: "working_diff" },
    });
    expect(
      resolveBotCompanionPanelAction({
        ...BASE,
        panel: "files",
        openedWorkspaceKeys: new Set([BASE.workspaceKey]),
      }),
    ).toBeNull();
  });

  it("does not override an existing panel, compact layout, or user tab changes", () => {
    expect(
      resolveBotCompanionPanelAction({
        ...BASE,
        panel: "files",
        openTargets: [{ kind: "files" }],
      }),
    ).toBeNull();
    expect(
      resolveBotCompanionPanelAction({ ...BASE, panel: "diff", layoutMode: "compact" }),
    ).toBeNull();
    expect(resolveBotCompanionPanelAction({ ...BASE, panel: "none" })).toBeNull();
  });

  it("uses real browser and terminal creation and rejects unavailable video panels", () => {
    expect(resolveBotCompanionPanelAction({ ...BASE, panel: "browser" })).toEqual({
      type: "create-browser",
    });
    expect(resolveBotCompanionPanelAction({ ...BASE, panel: "terminal" })).toEqual({
      type: "create-terminal",
    });
    expect(resolveBotCompanionPanelAction({ ...BASE, panel: "video" })).toEqual({
      type: "unsupported",
    });
  });
});
