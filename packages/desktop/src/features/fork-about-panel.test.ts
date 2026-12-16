import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DESKTOP_FORK_BUILD, forkAboutPanelOptions } from "./fork-about-panel.js";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

describe("forkAboutPanelOptions", () => {
  it("puts the djbclark fork build in macOS About panel parentheses without duplicating it", () => {
    expect(forkAboutPanelOptions("0.21.1", "darwin")).toEqual({
      applicationVersion: "0.21.1",
      version: DESKTOP_FORK_BUILD,
    });
  });

  it("includes the djbclark fork build in applicationVersion on non-macOS platforms", () => {
    expect(forkAboutPanelOptions("0.21.1", "linux")).toEqual({
      applicationVersion: `0.21.1 · ${DESKTOP_FORK_BUILD}`,
    });
    expect(forkAboutPanelOptions("0.21.1", "win32")).toEqual({
      applicationVersion: `0.21.1 · ${DESKTOP_FORK_BUILD}`,
    });
  });

  it("falls back cleanly when appVersion is blank", () => {
    expect(forkAboutPanelOptions("   ", "darwin")).toEqual({
      applicationVersion: DESKTOP_FORK_BUILD,
      version: DESKTOP_FORK_BUILD,
    });
    expect(forkAboutPanelOptions("", "linux")).toEqual({
      applicationVersion: DESKTOP_FORK_BUILD,
    });
  });

  it("wires app.setAboutPanelOptions in main.ts before app.whenReady() and keeps the native About menu role", () => {
    const main = readRepoFile("packages/desktop/src/main.ts");
    const call =
      "app.setAboutPanelOptions(forkAboutPanelOptions(app.getVersion(), process.platform));";
    expect(main.split(call)).toHaveLength(2);
    expect(main.indexOf(call)).toBeLessThan(main.indexOf("await app.whenReady()"));

    const menu = readRepoFile("packages/desktop/src/features/menu.ts");
    expect(menu).toContain('role: "about"');
  });

  it("keeps the djbclark fork build string identical across app, desktop, server, and cli", () => {
    const appFork = readRepoFile("packages/app/src/utils/fork-build.ts");
    const appMatch = /name:\s*"([^"]+)",\s*build:\s*(\d+)/.exec(appFork);
    expect(appMatch).not.toBeNull();
    const expected = `${appMatch![1]} fork ${appMatch![2]}`;
    expect(DESKTOP_FORK_BUILD).toBe(expected);
    expect(readRepoFile("packages/server/src/server/fork-build.ts")).toContain(`"${expected}"`);
    expect(readRepoFile("packages/cli/src/version.ts")).toContain(`"${expected}"`);
  });
});
