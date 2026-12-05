import { describe, expect, it } from "vitest";
import {
  resolveSidebarVisibleServerIds,
  type SidebarVisibleHostsInput,
} from "./sidebar-visible-hosts";

const ALL_SERVER_IDS = ["host-a", "host-b", "host-c"];

function resolve(overrides: Partial<SidebarVisibleHostsInput> = {}): string[] {
  return resolveSidebarVisibleServerIds({
    allServerIds: ALL_SERVER_IDS,
    selectedServerIds: [],
    activeServerIds: new Set(ALL_SERVER_IDS),
    hostRegistryLoaded: true,
    activeHostsOnly: false,
    ...overrides,
  });
}

describe("resolveSidebarVisibleServerIds", () => {
  it("shows every host when nothing is filtered", () => {
    expect(resolve()).toEqual(ALL_SERVER_IDS);
  });

  it("keeps registry order for the selected hosts", () => {
    expect(resolve({ selectedServerIds: ["host-c", "host-a"] })).toEqual(["host-a", "host-c"]);
  });

  it("falls back to every host after the registry drops the last pinned host", () => {
    expect(resolve({ selectedServerIds: ["removed-host"] })).toEqual(ALL_SERVER_IDS);
  });

  it("keeps the selection empty before the registry settles", () => {
    expect(resolve({ selectedServerIds: ["removed-host"], hostRegistryLoaded: false })).toEqual([]);
  });

  it("keeps only online hosts when active-only is on", () => {
    expect(resolve({ activeHostsOnly: true, activeServerIds: new Set(["host-b"]) })).toEqual([
      "host-b",
    ]);
  });

  it("intersects the host selection with the active hosts", () => {
    expect(
      resolve({
        activeHostsOnly: true,
        selectedServerIds: ["host-a", "host-b"],
        activeServerIds: new Set(["host-b", "host-c"]),
      }),
    ).toEqual(["host-b"]);
  });

  it("applies active-only after the removed-host fallback", () => {
    expect(
      resolve({
        activeHostsOnly: true,
        selectedServerIds: ["removed-host"],
        activeServerIds: new Set(["host-b"]),
      }),
    ).toEqual(["host-b"]);
  });

  it("stays empty when active-only finds no online host", () => {
    expect(resolve({ activeHostsOnly: true, activeServerIds: new Set() })).toEqual([]);
  });
});
