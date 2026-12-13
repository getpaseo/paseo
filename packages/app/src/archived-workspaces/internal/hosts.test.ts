import { describe, expect, it } from "vitest";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { mergeHostArchives } from "./hosts";

function payload(workspaceId: string, archivedAt: string): ArchivedWorkspacePayload {
  return {
    workspaceId,
    projectId: "prj-payments",
    projectName: "payments",
    name: workspaceId,
    branch: null,
    archivedAt,
    agents: [],
  };
}

const at = (minute: number) => `2026-11-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

function ids(list: { workspaces: { key: string }[] }) {
  return list.workspaces.map((workspace) => workspace.key);
}

describe("mergeHostArchives", () => {
  it("orders every host's workspaces together, latest archive first", () => {
    const merged = mergeHostArchives({
      hosts: [
        {
          serverId: "a",
          workspaces: [payload("new", at(30)), payload("old", at(10))],
          hasMore: false,
        },
        { serverId: "b", workspaces: [payload("middle", at(20))], hasMore: false },
      ],
      limit: 10,
    });

    expect(ids(merged)).toEqual(["a:new", "b:middle", "a:old"]);
    expect(merged.hasMore).toBe(false);
    expect(merged.workspaces[0].archivedAt).toEqual(new Date(at(30)));
  });

  it("keeps one order for equal archive times, whichever host answers first", () => {
    const a = { serverId: "a", workspaces: [payload("one", at(1))], hasMore: false };
    const b = { serverId: "b", workspaces: [payload("two", at(1))], hasMore: false };

    expect(ids(mergeHostArchives({ hosts: [a, b], limit: 10 }))).toEqual(["a:one", "b:two"]);
    expect(ids(mergeHostArchives({ hosts: [b, a], limit: 10 }))).toEqual(["a:one", "b:two"]);
  });

  it("says there is more when the hosts together exceed the limit", () => {
    const merged = mergeHostArchives({
      hosts: [
        { serverId: "a", workspaces: [payload("one", at(2))], hasMore: false },
        { serverId: "b", workspaces: [payload("two", at(1))], hasMore: false },
      ],
      limit: 1,
    });

    expect(ids(merged)).toEqual(["a:one"]);
    expect(merged.hasMore).toBe(true);
  });

  it("says there is more when one host cut its own list", () => {
    const merged = mergeHostArchives({
      hosts: [{ serverId: "a", workspaces: [payload("one", at(1))], hasMore: true }],
      limit: 5,
    });

    expect(merged.hasMore).toBe(true);
  });
});
