import { describe, expect, it } from "vitest";
import { resolveWorkspaceCommandCenterShortcuts } from "./workspace-shortcuts";

describe("resolveWorkspaceCommandCenterShortcuts", () => {
  it("assigns the New agent and Search files commands their own shortcuts", () => {
    const resolved = resolveWorkspaceCommandCenterShortcuts({
      overrides: {},
      platform: { isMac: true, usesDesktopBindings: true },
    });
    expect(resolved.newAgent).toEqual([["mod", "shift", "A"]]);
    expect(resolved.searchFiles).toEqual([["mod", "P"]]);
  });
});
