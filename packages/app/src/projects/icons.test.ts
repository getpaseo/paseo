import { describe, expect, it } from "vitest";
import { resolveProjectIconLookup, stabilizeProjectIconMap } from "./icons";

describe("project icon lookup", () => {
  const target = {
    projectId: "prj_host_local",
    iconWorkingDir: "/projects/paseo",
  };

  it("uses the host-local project ID with custom-icon-capable daemons", () => {
    expect(resolveProjectIconLookup(target, true)).toEqual({
      kind: "project",
      projectId: "prj_host_local",
    });
  });

  it("uses the project directory with legacy daemons", () => {
    expect(resolveProjectIconLookup(target, false)).toEqual({
      kind: "legacy",
      cwd: "/projects/paseo",
    });
  });

  it("waits while custom-icon capability is unknown", () => {
    expect(resolveProjectIconLookup(target, null)).toBeNull();
  });
});

describe("stabilizeProjectIconMap", () => {
  it("reuses the previous Map reference when keys and icon values match", () => {
    const first = new Map<string, string | null>([
      ["view-a", "data:image/png;base64,AAA"],
      ["view-b", null],
    ]);
    const sameEntries = new Map<string, string | null>([
      ["view-a", "data:image/png;base64,AAA"],
      ["view-b", null],
    ]);
    const changedValue = new Map<string, string | null>([
      ["view-a", "data:image/png;base64,BBB"],
      ["view-b", null],
    ]);
    const addedKey = new Map<string, string | null>([
      ["view-a", "data:image/png;base64,AAA"],
      ["view-b", null],
      ["view-c", null],
    ]);

    expect(stabilizeProjectIconMap(null, first)).toBe(first);
    expect(stabilizeProjectIconMap(first, sameEntries)).toBe(first);
    expect(stabilizeProjectIconMap(first, changedValue)).toBe(changedValue);
    expect(stabilizeProjectIconMap(first, addedKey)).toBe(addedKey);
  });
});
