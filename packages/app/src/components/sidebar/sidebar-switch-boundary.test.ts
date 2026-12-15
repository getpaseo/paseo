import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SIDEBAR_LIST_AND_ROW_FILES = [
  "../sidebar-workspace-list.tsx",
  "./sidebar-status-list.tsx",
  "./sidebar-workspace-row.tsx",
] as const;

describe("sidebar workspace switch import boundaries", () => {
  it("forbids sidebar list and row modules from importing route navigation or switch controller internals", () => {
    for (const relativePath of SIDEBAR_LIST_AND_ROW_FILES) {
      const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
      expect(source, `${relativePath} must not import navigateToWorkspace`).not.toMatch(
        /\bnavigateToWorkspace\b/,
      );
      expect(source, `${relativePath} must not import mobile-panels/workspace-switch`).not.toMatch(
        /mobile-panels\/workspace-switch/,
      );
      expect(source, `${relativePath} must not import mobile-panels/switch-cover`).not.toMatch(
        /mobile-panels\/switch-cover/,
      );
    }
  });

  it("keeps useSidebarSelectedWorkspace out of sidebar-status-list and sidebar-workspace-row", () => {
    for (const relativePath of ["./sidebar-status-list.tsx", "./sidebar-workspace-row.tsx"]) {
      const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
      expect(source, `${relativePath} must receive selected as a prop`).not.toMatch(
        /\buseSidebarSelectedWorkspace\b/,
      );
    }
  });

  it("keeps the switch cover spinner-only with no bare floating title input", () => {
    const source = readFileSync(
      new URL("../../mobile-panels/switch-cover.tsx", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\bTextInput\b/);
    expect(source).not.toMatch(/\bTitleField\b/);
    expect(source).not.toMatch(/\bThemedTitle\b/);
  });

  it("preserves Android foreground ripple and borderWidth reset contract on workspace rows", () => {
    const pressHighlight = readFileSync(
      new URL("../ui/press-highlight.android.tsx", import.meta.url),
      "utf8",
    );
    expect(pressHighlight).toMatch(/android_ripple/);
    expect(pressHighlight).toMatch(/foreground:\s*true/);
    expect(pressHighlight).toMatch(/TAP_TIMEOUT_MS\s*=\s*100/);
    expect(pressHighlight).toMatch(/borderWidth:\s*0/);
    expect(pressHighlight).toMatch(/overflow:\s*"hidden"/);

    const row = readFileSync(new URL("./sidebar-workspace-row.tsx", import.meta.url), "utf8");
    expect(row).toMatch(
      /highlightStyle=\{isEditingTitle \? undefined : styles\.workspaceRowPressed\}/,
    );
    expect(row).toMatch(/useWorkspaceRowPress/);
  });
});
