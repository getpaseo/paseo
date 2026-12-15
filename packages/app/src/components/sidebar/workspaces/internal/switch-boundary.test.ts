import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const RENDERER_FILES = [
  "./sidebar-list.tsx",
  "./sidebar-section.tsx",
  "./sidebar-header.tsx",
  "./sidebar-drag-sequence.tsx",
  "./sidebar-workspace-row.tsx",
] as const;

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe("sidebar workspaces module boundaries", () => {
  it("forbids sidebar list, section, header, drag, and row renderers from importing route navigation or switch controller internals", () => {
    for (const relativePath of RENDERER_FILES) {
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

  it("keeps useSidebarSelectedWorkspace out of all sidebar list, section, header, drag, and row renderers", () => {
    for (const relativePath of RENDERER_FILES) {
      const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
      expect(
        source,
        `${relativePath} must receive resolved data, never read selection`,
      ).not.toMatch(/\buseSidebarSelectedWorkspace\b/);
    }
  });

  it("forbids groupMode and Pinned branches inside React list, section, header, and row renderers", () => {
    for (const relativePath of RENDERER_FILES) {
      const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
      expect(source, `${relativePath} must not branch on groupMode`).not.toMatch(/\bgroupMode\b/);
      expect(source, `${relativePath} must not branch on SidebarGroupMode`).not.toMatch(
        /\bSidebarGroupMode\b/,
      );
      expect(source, `${relativePath} must not test a section key for Pinned`).not.toMatch(
        /section:pinned/,
      );
    }
  });

  it("confirms both old forked list implementations are deleted", () => {
    expect(existsSync(new URL("../../../sidebar-workspace-list.tsx", import.meta.url))).toBe(false);
    expect(existsSync(new URL("../../sidebar-status-list.tsx", import.meta.url))).toBe(false);
  });

  it("enforces the module boundary: no file outside components/sidebar/workspaces imports its internals", () => {
    const appSrcDir = fileURLToPath(new URL("../../../../../", import.meta.url));
    const workspacesDir = fileURLToPath(new URL("../", import.meta.url));
    const internalImportPattern = /(?:from|import\()\s*["'][^"']*sidebar\/workspaces\/internal\b/;
    const violations: string[] = [];
    for (const file of walkSourceFiles(appSrcDir)) {
      if (file.startsWith(workspacesDir)) continue;
      const source = readFileSync(file, "utf8");
      if (internalImportPattern.test(source)) {
        violations.push(file);
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps the switch cover spinner-only with no bare floating title input", () => {
    const source = readFileSync(
      new URL("../../../../mobile-panels/switch-cover.tsx", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\bTextInput\b/);
    expect(source).not.toMatch(/\bTitleField\b/);
    expect(source).not.toMatch(/\bThemedTitle\b/);
  });

  it("preserves Android foreground ripple and borderWidth reset contract on workspace rows", () => {
    const pressHighlight = readFileSync(
      new URL("../../../ui/press-highlight.android.tsx", import.meta.url),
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
