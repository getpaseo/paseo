import { compareMatchScores, scoreTextFields } from "@getpaseo/protocol/search/text-match";
import { describe, expect, it } from "vitest";

import {
  getAutocompleteFallbackIndex,
  orderAutocompleteOptions,
} from "@/components/ui/autocomplete-utils";
import {
  applySlashCommandReplacement,
  filterAndRankCommandAutocompleteEntries,
  filterInlineSkillCommandEntries,
  findActiveSlashCommand,
} from "./agent-command-autocomplete";

describe("filterAndRankCommandAutocompleteEntries", () => {
  const entries = [
    { source: "provider" as const, command: { name: "paseo-committee" } },
    { source: "provider" as const, command: { name: "commit" } },
    { source: "provider" as const, command: { name: "paseo-advisor" } },
  ];

  it("ranks command-name prefixes above later word-boundary partial matches", () => {
    const result = filterAndRankCommandAutocompleteEntries(entries, "comm");

    expect(result.map((entry) => entry.command.name)).toEqual(["commit", "paseo-committee"]);
  });

  it("matches client command aliases", () => {
    const result = filterAndRankCommandAutocompleteEntries(
      [
        { source: "client" as const, command: { name: "exit", aliases: ["quit", "q"] } },
        { source: "client" as const, command: { name: "clear", aliases: ["new"] } },
      ],
      "q",
    );

    expect(result.map((entry) => entry.command.name)).toEqual(["exit"]);
  });
});

describe("filterAndRankCommandAutocompleteEntries on an empty query", () => {
  const rootEntries = [
    { source: "client" as const, command: { name: "exit", aliases: ["quit", "q"] } },
    { source: "client" as const, command: { name: "clear", aliases: ["new"] } },
    { source: "plugin" as const, command: { name: "handoff" } },
    { source: "provider" as const, command: { name: "compact" } },
    { source: "provider" as const, command: { name: "review" } },
  ];

  function selectedOnEnter(query: string) {
    const listed = orderAutocompleteOptions(
      filterAndRankCommandAutocompleteEntries(rootEntries, query),
    );
    return listed[getAutocompleteFallbackIndex(listed.length)]?.command.name;
  }

  it("selects a provider command, never an immediate Paseo action", () => {
    expect(selectedOnEnter("")).toBe("compact");
  });

  it("lists Paseo actions farthest from the input", () => {
    const listed = orderAutocompleteOptions(
      filterAndRankCommandAutocompleteEntries(rootEntries, ""),
    );
    expect(listed.map((entry) => entry.command.name)).toEqual([
      "clear",
      "exit",
      "handoff",
      "review",
      "compact",
    ]);
  });

  it("still selects a typed Paseo action", () => {
    expect(selectedOnEnter("exit")).toBe("exit");
  });

  it("waits for a search when Paseo actions are all there is", () => {
    const clientOnly = rootEntries.filter((entry) => entry.source === "client");

    expect(filterAndRankCommandAutocompleteEntries(clientOnly, "")).toEqual([]);
    expect(
      filterAndRankCommandAutocompleteEntries(clientOnly, "ex").map((entry) => entry.command.name),
    ).toEqual(["exit"]);
  });
});

describe("findActiveSlashCommand", () => {
  it("detects a slash command token in the middle of the prompt", () => {
    const text = "use /tas before implementation";

    expect(
      findActiveSlashCommand({
        text,
        cursorIndex: "use /tas".length,
      }),
    ).toEqual({
      start: 4,
      end: "use /tas".length,
      query: "tas",
      position: "inline",
    });
  });

  it("classifies a slash command token at the prompt start", () => {
    expect(
      findActiveSlashCommand({
        text: "/rew",
        cursorIndex: "/rew".length,
      }),
    ).toEqual({
      start: 0,
      end: "/rew".length,
      query: "rew",
      position: "start",
    });
  });

  it("returns null when the cursor is outside the slash token", () => {
    expect(
      findActiveSlashCommand({
        text: "use /taste now",
        cursorIndex: "use /taste now".length,
      }),
    ).toBeNull();
  });

  it("returns null for slash-delimited paths", () => {
    expect(
      findActiveSlashCommand({
        text: "read /tmp/project",
        cursorIndex: "read /tmp/project".length,
      }),
    ).toBeNull();
  });
});

describe("applySlashCommandReplacement", () => {
  it("replaces only the active slash token", () => {
    const text = "use /tas before implementation";

    expect(
      applySlashCommandReplacement({
        text,
        command: { start: 4, end: "use /tas".length, query: "tas", position: "inline" },
        commandName: "taste",
      }),
    ).toBe("use /taste before implementation");
  });

  it("commits an inline slash token at the prompt tail", () => {
    const text = "use /tas";

    expect(
      applySlashCommandReplacement({
        text,
        command: { start: 4, end: text.length, query: "tas", position: "inline" },
        commandName: "taste",
      }),
    ).toBe("use /taste ");
  });

  it("commits a start slash token at the prompt tail", () => {
    const text = "/tas";

    expect(
      applySlashCommandReplacement({
        text,
        command: { start: 0, end: text.length, query: "tas", position: "start" },
        commandName: "taste",
      }),
    ).toBe("/taste ");
  });
});

describe("filterInlineSkillCommandEntries", () => {
  it("keeps provider skills and drops executable commands", () => {
    const entries = [
      { source: "client" as const, command: { name: "clear", kind: "command" } },
      { source: "provider" as const, command: { name: "compact", kind: "command" } },
      { source: "provider" as const, command: { name: "taste", kind: "skill" } },
    ];

    expect(filterInlineSkillCommandEntries(entries).map((entry) => entry.command.name)).toEqual([
      "taste",
    ]);
  });
});

interface TestCommandEntry {
  source: "provider" | "plugin" | "client";
  command: {
    name: string;
    aliases?: readonly string[];
    kind?: string;
  };
}

const BASELINE_EMPTY_QUERY_SOURCE_ORDER = {
  provider: 0,
  plugin: 1,
  client: 2,
} as const;

const BASELINE_INVALID_SLASH_CHARS = /[/\s\n\r\t"']/;

function baselineFilterAndRank<TEntry extends TestCommandEntry>(
  entries: readonly TEntry[],
  query: string,
): TEntry[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (normalizedQuery.length === 0) {
    if (entries.every((entry) => entry.source === "client")) return [];
    return [...entries].sort(
      (a, b) =>
        BASELINE_EMPTY_QUERY_SOURCE_ORDER[a.source] - BASELINE_EMPTY_QUERY_SOURCE_ORDER[b.source],
    );
  }
  const scored = entries
    .map((entry) => ({
      entry,
      score: scoreTextFields(normalizedQuery, [
        entry.command.name,
        ...(entry.command.aliases ?? []),
      ]),
    }))
    .filter(
      (item): item is { entry: TEntry; score: NonNullable<typeof item.score> } =>
        item.score !== null,
    );
  scored.sort((a, b) => {
    const cmp = compareMatchScores(a.score, b.score);
    if (cmp !== 0) return cmp;
    return a.entry.command.name.localeCompare(b.entry.command.name);
  });
  return scored.map((item) => item.entry);
}

function baselineFindActiveSlashCommand(input: { text: string; cursorIndex: number }) {
  const clampedCursor = Math.max(0, Math.min(input.cursorIndex, input.text.length));
  const beforeCursor = input.text.slice(0, clampedCursor);
  for (
    let slashIndex = beforeCursor.lastIndexOf("/");
    slashIndex >= 0;
    slashIndex = slashIndex === 0 ? -1 : beforeCursor.lastIndexOf("/", slashIndex - 1)
  ) {
    const previousCharacter = slashIndex > 0 ? input.text[slashIndex - 1] : "";
    if (previousCharacter && !/\s/.test(previousCharacter)) {
      continue;
    }
    const query = beforeCursor.slice(slashIndex + 1);
    if (BASELINE_INVALID_SLASH_CHARS.test(query)) {
      continue;
    }
    return {
      start: slashIndex,
      end: clampedCursor,
      query,
      position: slashIndex === 0 ? ("start" as const) : ("inline" as const),
    };
  }
  return null;
}

describe("filterAndRankCommandAutocompleteEntries extended coverage", () => {
  it("preserves exact 3-bucket relative order on empty and whitespace-only queries", () => {
    const interleaved: TestCommandEntry[] = [
      { source: "client", command: { name: "c-zeta" } },
      { source: "plugin", command: { name: "pl-beta" } },
      { source: "provider", command: { name: "pr-gamma" } },
      { source: "client", command: { name: "c-alpha" } },
      { source: "provider", command: { name: "pr-alpha" } },
      { source: "plugin", command: { name: "pl-alpha" } },
      { source: "provider", command: { name: "pr-beta" } },
    ];

    const expected = [
      "pr-gamma",
      "pr-alpha",
      "pr-beta",
      "pl-beta",
      "pl-alpha",
      "c-zeta",
      "c-alpha",
    ];
    expect(
      filterAndRankCommandAutocompleteEntries(interleaved, "").map((e) => e.command.name),
    ).toEqual(expected);
    expect(
      filterAndRankCommandAutocompleteEntries(interleaved, "   \t\n  ").map((e) => e.command.name),
    ).toEqual(expected);
    expect(filterAndRankCommandAutocompleteEntries([], "")).toEqual([]);
  });

  it("ranks exact alias matches above name prefix matches and breaks ties with localeCompare", () => {
    const entries: TestCommandEntry[] = [
      { source: "provider", command: { name: "zebra-cmd" } },
      { source: "provider", command: { name: "alpha-cmd" } },
      { source: "client", command: { name: "status", aliases: ["st", "cmd"] } },
      { source: "plugin", command: { name: "cmd-runner", aliases: [] } },
      { source: "provider", command: { name: "cmd-alpha" } },
    ];

    const result = filterAndRankCommandAutocompleteEntries(entries, "cmd");
    expect(result).toEqual(baselineFilterAndRank(entries, "cmd"));
    expect(result.map((e) => e.command.name)).toEqual([
      "status", // exact match on alias "cmd" (tier 0)
      "cmd-alpha", // whole-word match at offset 0, localeCompare before cmd-runner
      "cmd-runner", // whole-word match at offset 0
      "alpha-cmd", // whole-word match at offset 6, localeCompare before zebra-cmd
      "zebra-cmd", // whole-word match at offset 6
    ]);
  });

  it("supports multi-token queries across command name and aliases", () => {
    const entries: TestCommandEntry[] = [
      { source: "provider", command: { name: "git-commit", aliases: ["gc", "save"] } },
      { source: "provider", command: { name: "git-rebase", aliases: ["commit-amend"] } },
      { source: "plugin", command: { name: "commit-lint" } },
      { source: "client", command: { name: "git-status" } },
    ];

    expect(filterAndRankCommandAutocompleteEntries(entries, "git comm")).toEqual(
      baselineFilterAndRank(entries, "git comm"),
    );
    expect(
      filterAndRankCommandAutocompleteEntries(entries, "git comm").map((e) => e.command.name),
    ).toEqual(["git-rebase", "git-commit"]);
  });

  it("matches baseline identically across randomized commands and queries", () => {
    const sources: TestCommandEntry["source"][] = ["provider", "plugin", "client"];
    const words = [
      "paseo",
      "commit",
      "review",
      "compact",
      "clear",
      "exit",
      "handoff",
      "taste",
      "git",
      "build",
      "test",
      "lint",
      "deploy",
      "search",
      "panel",
    ];
    let state = 0x1234_5678;
    const next = () => {
      state = (state * 1_664_525 + 1_013_904_223) >>> 0;
      return state;
    };

    const entries: TestCommandEntry[] = [];
    for (let index = 0; index < 300; index += 1) {
      const w1 = words[next() % words.length]!;
      const w2 = words[next() % words.length]!;
      const aliasCount = next() % 4;
      let aliases: string[] | undefined;
      if (aliasCount > 0) {
        aliases = [];
        for (let a = 0; a < aliasCount; a += 1) {
          aliases.push(`${words[next() % words.length]!}-${next() % 20}`);
        }
      }
      entries.push({
        source: sources[next() % sources.length]!,
        command: {
          name: `${w1}-${w2}-${index}`,
          aliases,
        },
      });
    }

    const queries = [
      "",
      "   ",
      "comm",
      "COMM",
      "paseo",
      "git build",
      "cm",
      "panel 1",
      "nonexistent-xyz",
      "test-5",
      "rev hand",
    ];

    for (const query of queries) {
      expect(filterAndRankCommandAutocompleteEntries(entries, query)).toEqual(
        baselineFilterAndRank(entries, query),
      );
    }
  });
});

describe("findActiveSlashCommand extended coverage", () => {
  it("handles newlines, tabs, unicode whitespace, quotes, mid-word slashes, start-of-text, and bounds", () => {
    const cases: Array<{ text: string; cursorIndex: number }> = [
      { text: "", cursorIndex: 0 },
      { text: "/", cursorIndex: 1 },
      { text: "/commit", cursorIndex: 0 },
      { text: "/commit", cursorIndex: -5 },
      { text: "/commit", cursorIndex: 999 },
      { text: "line1\n/rev", cursorIndex: "line1\n/rev".length },
      { text: "line1\r\n/rev", cursorIndex: "line1\r\n/rev".length },
      { text: "prefix\t/tab", cursorIndex: "prefix\t/tab".length },
      { text: "prefix\u00a0/nbsp", cursorIndex: "prefix\u00a0/nbsp".length },
      { text: "hello /", cursorIndex: "hello /".length },
      { text: 'say "/quoted', cursorIndex: 'say "/quoted'.length },
      { text: "say '/quoted", cursorIndex: "say '/quoted".length },
      { text: 'hello /foo"bar', cursorIndex: 'hello /foo"bar'.length },
      { text: "hello /foo'bar", cursorIndex: "hello /foo'bar".length },
      { text: "https://example.com/path", cursorIndex: "https://example.com/path".length },
      { text: "foo/bar", cursorIndex: "foo/bar".length },
      { text: "first /one second /two third", cursorIndex: "first /one".length },
      { text: "first /one second /two third", cursorIndex: "first /one second /two".length },
      { text: "first /one second /two third", cursorIndex: "first /one second /two ".length },
      { text: "/a/b", cursorIndex: "/a/b".length },
      { text: " /a/b", cursorIndex: " /a/b".length },
    ];

    for (const testCase of cases) {
      expect(findActiveSlashCommand(testCase)).toEqual(baselineFindActiveSlashCommand(testCase));
    }
  });

  it("handles 1MB prompts at tail with and without an active slash command", () => {
    const chunk = "See /usr/local/bin/paseo and https://example.com/a/b/c for details.\n";
    const body = chunk.repeat(Math.ceil((1024 * 1024) / chunk.length));

    const withSlash = `${body}/commit`;
    const expectedActive = {
      start: body.length,
      end: withSlash.length,
      query: "commit",
      position: "inline" as const,
    };
    expect(findActiveSlashCommand({ text: withSlash, cursorIndex: withSlash.length })).toEqual(
      expectedActive,
    );
    expect(findActiveSlashCommand({ text: withSlash, cursorIndex: withSlash.length })).toEqual(
      baselineFindActiveSlashCommand({ text: withSlash, cursorIndex: withSlash.length }),
    );

    const withoutSlash = `${body}plain-text-token`;
    expect(
      findActiveSlashCommand({ text: withoutSlash, cursorIndex: withoutSlash.length }),
    ).toBeNull();
    expect(
      findActiveSlashCommand({ text: withoutSlash, cursorIndex: withoutSlash.length }),
    ).toEqual(
      baselineFindActiveSlashCommand({ text: withoutSlash, cursorIndex: withoutSlash.length }),
    );
  });
});
