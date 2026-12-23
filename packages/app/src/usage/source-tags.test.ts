import { describe, expect, it } from "vitest";
import { usageSourceTags } from "./source-tags";
import type { UsageReportEntry } from "./types";

function login(key: string, ...instances: string[]): UsageReportEntry {
  return {
    id: `acme:${key}`,
    sourceId: "acme",
    sourceLabel: "Acme",
    account: {},
    fetchedAt: "2026-12-22T00:00:00.000Z",
    report: { status: "available", windows: [] },
    providerInstances: instances.map((label) => ({ id: label, label })),
  };
}

function tags(...logins: UsageReportEntry[]): (string | undefined)[] {
  const byId = usageSourceTags(logins);
  return logins.map((entry) => byId.get(entry.id));
}

describe("usageSourceTags", () => {
  it("drops the words every name starts with, which would fill the mark", () => {
    expect(
      tags(
        login("a", "Acme (Consulting East)"),
        login("b", "Acme (Consulting West)"),
        login("c", "Acme"),
      ),
    ).toEqual(["East", "West", undefined]);
    expect(
      tags(
        login("a", "Acme (Consulting East)", "Acme (Consulting West)"),
        login("b", "Acme (Consulting North)"),
      ),
    ).toEqual(["East · West", "North"]);
  });

  it("keeps a word in every name", () => {
    expect(tags(login("a", "Acme (Work)"), login("b", "Acme (Work Backup)"))).toEqual([
      "Work",
      "Work Backup",
    ]);
  });
});
