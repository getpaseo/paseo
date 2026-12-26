import { describe, expect, it } from "vitest";
import { resolveWorkspaceLabelCatalog } from "./workspace-registration";

describe("resolveWorkspaceLabelCatalog", () => {
  const labels = [
    { name: "Urgent", color: "red" as const },
    { name: "Backend", color: "sky" as const },
  ];
  const disconnectedHint = "Host is not connected";

  it("keeps cached workspace labels visible while offline with assignment disabled and a disconnected hint", () => {
    const online = resolveWorkspaceLabelCatalog({
      labelHost: { status: "online" },
      labelDefinitions: labels,
      assignedLabels: ["urgent"],
      disconnectedHint,
    });
    const offline = resolveWorkspaceLabelCatalog({
      labelHost: { status: "offline" },
      labelDefinitions: labels,
      assignedLabels: ["urgent"],
      disconnectedHint,
    });

    expect(
      online?.map(({ name, assigned, disabled, hint }) => ({ name, assigned, disabled, hint })),
    ).toEqual([
      { name: "Urgent", assigned: true, disabled: undefined, hint: undefined },
      { name: "Backend", assigned: false, disabled: undefined, hint: undefined },
    ]);
    expect(
      offline?.map(({ name, assigned, disabled, hint }) => ({ name, assigned, disabled, hint })),
    ).toEqual([
      { name: "Urgent", assigned: true, disabled: true, hint: disconnectedHint },
      { name: "Backend", assigned: false, disabled: true, hint: disconnectedHint },
    ]);
  });

  it("returns null before a catalog has loaded or when the host is unsupported", () => {
    expect(
      resolveWorkspaceLabelCatalog({
        labelHost: undefined,
        labelDefinitions: labels,
        assignedLabels: [],
        disconnectedHint,
      }),
    ).toBeNull();
    expect(
      resolveWorkspaceLabelCatalog({
        labelHost: { status: "offline" },
        labelDefinitions: [],
        assignedLabels: [],
        disconnectedHint,
      }),
    ).toBeNull();
    expect(
      resolveWorkspaceLabelCatalog({
        labelHost: { status: "unsupported" },
        labelDefinitions: labels,
        assignedLabels: [],
        disconnectedHint,
      }),
    ).toBeNull();
  });
});
