import { describe, expect, it } from "vitest";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { installedPluginChoice, matchListing } from "./install-target";
import { pluginsAcrossHosts } from "./plugin-hosts";
import { copyOf, listedPlugin, pluginHost } from "./plugin-hosts.fixtures";

const PUBLISHED = "2026-01-01T00:00:00Z";

function listing(version: string, author = "acme"): PluginListing {
  return {
    id: "acme/notes",
    name: "Notes",
    description: "Keeps notes",
    categories: [],
    author: { github: author },
    repository: { url: `https://github.com/${author}/notes` },
    artifact: { kind: "npm", package: `@${author}/notes`, version },
    media: [],
    submittedAt: PUBLISHED,
    reviewedAt: PUBLISHED,
    updatedAt: PUBLISHED,
    publishedAt: PUBLISHED,
  };
}

function answer(serverId: string, value?: PluginListing) {
  return { serverId, pending: false, listing: value };
}

const confirmed = { serverId: "laptop", value: listing("1.0.0") };

describe("matchListing", () => {
  it("only matches hosts whose directory has the confirmed author, source and version", () => {
    const { matches } = matchListing(confirmed, [
      answer("same", listing("1.0.0")),
      answer("newer", listing("1.1.0")),
      answer("imposter", listing("1.0.0", "someone-else")),
      answer("without"),
    ]);
    expect(Object.fromEntries(matches)).toEqual({
      same: "same",
      newer: "differs",
      imposter: "differs",
      without: "missing",
    });
  });

  it("does not match a host until its directory has answered", () => {
    const { matches } = matchListing(confirmed, [{ serverId: "desk", pending: true }]);
    expect(matches.get("desk")).toBe("checking");
  });

  it("confirms the first host's listing when it has none to start with", () => {
    const answers = [
      answer("without"),
      answer("desk", listing("2.0.0")),
      answer("box", listing("1.0.0")),
    ];
    const { listing: found, matches } = matchListing(undefined, answers);
    expect(found).toEqual({ serverId: "desk", value: listing("2.0.0") });
    expect(Object.fromEntries(matches)).toEqual({
      without: "missing",
      desk: "same",
      box: "differs",
    });

    const waiting = matchListing(undefined, [...answers, { serverId: "slow", pending: true }]);
    expect(waiting.listing).toBeUndefined();
    expect(new Set(waiting.matches.values())).toEqual(new Set(["checking"]));
  });
});

describe("installedPluginChoice", () => {
  it("claims no version for a plugin offered from another host's copy", () => {
    const [entry] = pluginsAcrossHosts([pluginHost("desk", [copyOf(listedPlugin("acme/notes"))])]);
    const choice = installedPluginChoice(entry!, { serverId: "laptop", listing: undefined }, "en");
    expect(choice).toMatchObject({ source: "acme/notes", sourceLabel: "acme/notes" });
    expect(choice?.version).toBeUndefined();
  });
});
