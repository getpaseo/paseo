import { describe, expect, it } from "vitest";
import { resolveWorkspaceLabelCatalog } from "./workspace-registration";

describe("resolveWorkspaceLabelCatalog", () => {
  const labels = [
    { name: "Urgent", color: "red" as const },
    { name: "Backend", color: "sky" as const },
  ];

  it("keeps cached workspace labels visible while the host is offline", () => {
    const online = resolveWorkspaceLabelCatalog({
      labelHost: { status: "online" },
      labelDefinitions: labels,
      assignedLabels: ["urgent"],
    });
    const offline = resolveWorkspaceLabelCatalog({
      labelHost: { status: "offline" },
      labelDefinitions: labels,
      assignedLabels: ["urgent"],
    });

    expect(online?.map(({ name, assigned }) => ({ name, assigned }))).toEqual([
      { name: "Urgent", assigned: true },
      { name: "Backend", assigned: false },
    ]);
    expect(offline?.map(({ name, assigned }) => ({ name, assigned }))).toEqual([
      { name: "Urgent", assigned: true },
      { name: "Backend", assigned: false },
    ]);
  });

  it("returns null before a catalog has loaded or when the host is unsupported", () => {
    expect(
      resolveWorkspaceLabelCatalog({
        labelHost: undefined,
        labelDefinitions: labels,
        assignedLabels: [],
      }),
    ).toBeNull();
    expect(
      resolveWorkspaceLabelCatalog({
        labelHost: { status: "offline" },
        labelDefinitions: [],
        assignedLabels: [],
      }),
    ).toBeNull();
    expect(
      resolveWorkspaceLabelCatalog({
        labelHost: { status: "unsupported" },
        labelDefinitions: labels,
        assignedLabels: [],
      }),
    ).toBeNull();
  });
});
