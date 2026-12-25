import { describe, expect, it } from "vitest";

import {
  getAutocompleteFallbackIndex,
  orderAutocompleteOptions,
} from "@/components/ui/autocomplete-utils";
import {
  filterAndRankCommandAutocompleteEntries,
  filterInlineSkillCommandEntries,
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
