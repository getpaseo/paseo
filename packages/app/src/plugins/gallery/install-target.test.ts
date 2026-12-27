import { describe, expect, it } from "vitest";
import type { PluginListing, PluginListingDetail } from "@getpaseo/protocol/plugin-registry";
import {
  confirmChoice,
  installedPluginChoice,
  listingInstallChoice,
  type InstallChoice,
  type ListingAnswer,
} from "./install-target";
import { pluginsAcrossHosts } from "./plugin-hosts";
import { copyOf, listedPlugin, pluginHost } from "./plugin-hosts.fixtures";

const PUBLISHED = "2026-01-01T00:00:00Z";

function listing(
  version: string,
  overrides: Partial<PluginListing> = {},
): PluginListingDetail & PluginListing {
  return {
    id: "acme/notes",
    name: "Notes",
    description: "Keeps notes",
    categories: [],
    author: { github: "acme" },
    repository: { url: "https://github.com/acme/notes" },
    artifact: { kind: "npm", package: "@acme/notes", version },
    media: [],
    submittedAt: PUBLISHED,
    reviewedAt: PUBLISHED,
    updatedAt: PUBLISHED,
    publishedAt: PUBLISHED,
    readme: "",
    ...overrides,
  };
}

function answer(serverId: string, value?: PluginListingDetail): ListingAnswer {
  return { serverId, listingId: "acme/notes", pending: false, listing: value };
}

const waiting = (serverId: string): ListingAnswer => ({ ...answer(serverId), pending: true });

/** Picked in the laptop's directory, which had 1.0.0 when it was browsed. */
const picked = listingInstallChoice({ serverId: "laptop", listing: listing("1.0.0") }, "en");

function confirm(answers: readonly ListingAnswer[], choice: InstallChoice = picked) {
  const confirmed = confirmChoice(choice, answers, "en");
  return { version: confirmed.choice.version, matches: Object.fromEntries(confirmed.matches) };
}

describe("confirmChoice", () => {
  it.each([
    ["author", listing("1.0.0", { author: { github: "someone-else" } })],
    ["repository", listing("1.0.0", { repository: { url: "https://github.com/fork/notes" } })],
    [
      "package",
      listing("1.0.0", { artifact: { kind: "npm", package: "@fork/notes", version: "1.0.0" } }),
    ],
    ["version", listing("1.1.0")],
  ])("does not match a host whose listing has another %s", (_, other) => {
    const { matches } = confirm([
      answer("laptop", listing("1.0.0")),
      answer("same", listing("1.0.0")),
      answer("other", other),
      answer("without"),
    ]);
    expect(matches).toEqual({
      laptop: "same",
      same: "same",
      other: "differs",
      without: "missing",
    });
  });

  it("confirms what the directory has now, not what it had when it was browsed", () => {
    const answers = [answer("laptop", listing("2.0.0")), answer("desk", listing("1.0.0"))];
    expect(confirm(answers)).toEqual({
      version: "2.0.0",
      matches: { laptop: "same", desk: "differs" },
    });
  });

  it("matches no host until the directory it was picked in has answered", () => {
    expect(confirm([waiting("laptop"), answer("desk", listing("1.0.0"))]).matches).toEqual({
      laptop: "checking",
      desk: "checking",
    });
  });

  it("confirms the first host's listing once none is left where it was picked", () => {
    const answers = [
      answer("laptop"),
      answer("desk", listing("2.0.0")),
      answer("box", listing("1.0.0")),
    ];
    expect(confirm(answers)).toEqual({
      version: "2.0.0",
      matches: { laptop: "missing", desk: "same", box: "differs" },
    });
    const unsettled = confirm([...answers, waiting("slow")]).matches;
    expect(new Set(Object.values(unsettled))).toEqual(new Set(["checking"]));
  });

  it("only listens to answers about the same plugin", () => {
    const other = { ...answer("laptop", listing("9.0.0")), listingId: "acme/timer" };
    expect(confirm([other, answer("laptop", listing("1.0.0"))]).version).toBe("1.0.0");
  });
});

describe("installedPluginChoice", () => {
  it("claims no version for a plugin offered from another host's copy", () => {
    const [entry] = pluginsAcrossHosts([pluginHost("desk", [copyOf(listedPlugin("acme/notes"))])]);
    const choice = installedPluginChoice(entry!, { serverId: "laptop", listing: undefined }, "en");
    expect(choice).toMatchObject({
      source: "acme/notes",
      sourceLabel: "acme/notes",
      readerId: "laptop",
    });
    expect(choice?.version).toBeUndefined();
  });
});
