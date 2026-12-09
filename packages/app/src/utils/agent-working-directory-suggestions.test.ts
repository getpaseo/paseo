import { describe, expect, it } from "vitest";
import {
  collectAgentWorkingDirectorySuggestions,
  type AgentWorkingDirectorySource,
} from "@/utils/agent-working-directory-suggestions";

const BASELINE_WORKTREE_PATTERN = /(^|\/)\.paseo\/worktrees(\/|$)/;

function baselineCollectAgentWorkingDirectorySuggestions(
  sources: Iterable<AgentWorkingDirectorySource>,
): string[] {
  const lastSeenByPath = new Map<string, number>();

  for (const source of sources) {
    const cwd = source.cwd?.trim();
    if (!cwd) {
      continue;
    }
    if (BASELINE_WORKTREE_PATTERN.test(cwd.replace(/\\/g, "/"))) {
      continue;
    }

    const date = source.lastActivityAt ?? source.createdAt;
    const value = date instanceof Date ? date.getTime() : 0;
    const timestamp = Number.isFinite(value) ? value : 0;
    const previous = lastSeenByPath.get(cwd);
    if (previous === undefined || timestamp > previous) {
      lastSeenByPath.set(cwd, timestamp);
    }
  }

  return Array.from(lastSeenByPath.entries())
    .sort((left, right) => {
      const timeDiff = right[1] - left[1];
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return left[0].localeCompare(right[0]);
    })
    .map(([cwd]) => cwd);
}

describe("collectAgentWorkingDirectorySuggestions", () => {
  it("deduplicates by cwd and sorts by most recent timestamp", () => {
    const results = collectAgentWorkingDirectorySuggestions([
      {
        cwd: "/Users/me/project-alpha",
        createdAt: new Date("2026-02-10T10:00:00.000Z"),
      },
      {
        cwd: "/Users/me/project-beta",
        createdAt: new Date("2026-02-11T10:00:00.000Z"),
      },
      {
        cwd: "/Users/me/project-alpha",
        lastActivityAt: new Date("2026-02-12T10:00:00.000Z"),
      },
      {
        cwd: "/Users/me/project-alpha",
        lastActivityAt: new Date("2026-02-09T10:00:00.000Z"),
      },
    ]);

    expect(results).toEqual(["/Users/me/project-alpha", "/Users/me/project-beta"]);
  });

  it("excludes Paseo-owned worktree paths across POSIX, Windows, and mixed separators", () => {
    const results = collectAgentWorkingDirectorySuggestions([
      {
        cwd: "/Users/me/repo/.paseo/worktrees/feature-a",
        createdAt: new Date("2026-02-12T10:00:00.000Z"),
      },
      {
        cwd: "/Users/me/repo/.paseo/worktrees/feature-a",
        createdAt: new Date("2026-02-13T10:00:00.000Z"),
      },
      {
        cwd: "/Users/me/repo",
        createdAt: new Date("2026-02-10T10:00:00.000Z"),
      },
      {
        cwd: "C:\\Users\\me\\repo\\.paseo\\worktrees\\feature-b",
        createdAt: new Date("2026-02-11T10:00:00.000Z"),
      },
      {
        cwd: "C:\\Users\\me\\repo\\.paseo\\worktrees\\feature-b",
        createdAt: new Date("2026-02-14T10:00:00.000Z"),
      },
      {
        cwd: ".paseo/worktrees",
        createdAt: new Date("2026-02-15T10:00:00.000Z"),
      },
      {
        cwd: ".paseo\\worktrees\\",
        createdAt: new Date("2026-02-15T10:00:00.000Z"),
      },
      {
        cwd: "C:\\Users\\me\\repo/.paseo\\worktrees/mixed",
        createdAt: new Date("2026-02-15T10:00:00.000Z"),
      },
    ]);

    expect(results).toEqual(["/Users/me/repo"]);
  });

  it("keeps non-worktree paths containing .paseo or different casing", () => {
    const ts = new Date("2026-02-10T10:00:00.000Z");
    const sources: AgentWorkingDirectorySource[] = [
      { cwd: "/Users/me/repo/.paseo/config", createdAt: ts },
      { cwd: "/Users/me/repo/my.paseo/worktrees/feature", createdAt: ts },
      { cwd: "/Users/me/repo/.paseo/worktrees-extra/feature", createdAt: ts },
      { cwd: "/Users/me/repo/.PASEO/worktrees/feature", createdAt: ts },
      { cwd: "/Users/me/repo/.paseo/WORKTREES/feature", createdAt: ts },
      { cwd: "C:\\Users\\me\\repo\\.paseo\\cache", createdAt: ts },
    ];

    expect(collectAgentWorkingDirectorySuggestions(sources)).toEqual(
      baselineCollectAgentWorkingDirectorySuggestions(sources),
    );
  });

  it("trims ASCII and Unicode whitespace and ignores empty cwd values", () => {
    const results = collectAgentWorkingDirectorySuggestions([
      { cwd: "", createdAt: new Date("2026-02-10T10:00:00.000Z") },
      { cwd: "   \t\n ", createdAt: new Date("2026-02-10T10:00:00.000Z") },
      { cwd: "\u00a0\u2000", createdAt: new Date("2026-02-10T10:00:00.000Z") },
      { cwd: null, createdAt: new Date("2026-02-11T10:00:00.000Z") },
      { cwd: undefined, lastActivityAt: new Date("2026-02-12T10:00:00.000Z") },
      {
        cwd: "  /Users/me/project  ",
        createdAt: new Date("2026-02-09T10:00:00.000Z"),
      },
      {
        cwd: "\u00a0/Users/me/project\u00a0",
        lastActivityAt: new Date("2026-02-14T10:00:00.000Z"),
      },
      {
        cwd: "  /Users/me/repo/.paseo/worktrees/trimmed  ",
        lastActivityAt: new Date("2026-02-15T10:00:00.000Z"),
      },
      {
        cwd: "/Users/me/other",
        createdAt: new Date("2026-02-13T10:00:00.000Z"),
      },
    ]);

    expect(results).toEqual(["/Users/me/project", "/Users/me/other"]);
  });

  it("breaks equal-timestamp ties in localeCompare order and handles invalid/missing dates", () => {
    const sameDate = new Date("2026-02-10T10:00:00.000Z");
    const sources: AgentWorkingDirectorySource[] = [
      { cwd: "/Users/me/zeta", createdAt: sameDate },
      { cwd: "/Users/me/Alpha", createdAt: sameDate },
      { cwd: "/Users/me/alpha", createdAt: sameDate },
      { cwd: "C:\\Users\\me\\beta", createdAt: sameDate },
      { cwd: "/Users/me/missing-date" },
      {
        cwd: "/Users/me/invalid-last-activity",
        lastActivityAt: new Date(Number.NaN),
        createdAt: new Date("2026-02-12T10:00:00.000Z"),
      },
      {
        cwd: "/Users/me/invalid-created",
        createdAt: new Date(Number.NaN),
      },
    ];

    expect(collectAgentWorkingDirectorySuggestions(sources)).toEqual(
      baselineCollectAgentWorkingDirectorySuggestions(sources),
    );
  });

  it("handles empty inputs, single-item inputs, and generic iterables", () => {
    expect(collectAgentWorkingDirectorySuggestions([])).toEqual([]);
    expect(collectAgentWorkingDirectorySuggestions([{ cwd: "/Users/me/only" }])).toEqual([
      "/Users/me/only",
    ]);

    function* generateSources(): Generator<AgentWorkingDirectorySource> {
      yield { cwd: "/Users/me/b", createdAt: new Date(1000) };
      yield { cwd: "/Users/me/a", createdAt: new Date(2000) };
      yield { cwd: "/Users/me/b", lastActivityAt: new Date(3000) };
    }

    expect(collectAgentWorkingDirectorySuggestions(generateSources())).toEqual([
      "/Users/me/b",
      "/Users/me/a",
    ]);
  });

  it("matches baseline exactly across mixed duplicate, Windows, worktree, and tied inputs", () => {
    const timestamps = [
      null,
      undefined,
      new Date(Number.NaN),
      new Date("2026-01-01T00:00:00.000Z"),
      new Date("2026-01-02T00:00:00.000Z"),
      new Date("2026-01-03T00:00:00.000Z"),
      new Date("2026-01-04T00:00:00.000Z"),
    ];
    const pool = [
      "/Users/dev/project-a",
      " /Users/dev/project-a ",
      "/Users/dev/Project-A",
      "/Users/dev/project-b",
      "C:\\Users\\dev\\win-repo",
      "C:\\Users\\dev\\Win-Repo",
      "/Users/dev/repo/.paseo/worktrees/wt-1",
      "C:\\Users\\dev\\repo\\.paseo\\worktrees\\wt-2",
      "/Users/dev/repo/.PASEO/worktrees/not-excluded",
      "/Users/dev/repo/.paseo/worktrees-custom/kept",
      "/Users/dev/repo/.paseo/settings",
      "   ",
      "",
      null,
      undefined,
    ];

    const sources: AgentWorkingDirectorySource[] = [];
    for (let i = 0; i < 600; i += 1) {
      sources.push({
        cwd: pool[(i * 7 + 3) % pool.length],
        createdAt: timestamps[(i * 5 + 1) % timestamps.length],
        lastActivityAt: timestamps[(i * 3 + 2) % timestamps.length],
      });
    }

    expect(collectAgentWorkingDirectorySuggestions(sources)).toEqual(
      baselineCollectAgentWorkingDirectorySuggestions(sources),
    );
  });
});
