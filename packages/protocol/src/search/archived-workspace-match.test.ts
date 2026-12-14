import { describe, expect, it } from "vitest";

import { matchArchivedWorkspace } from "./archived-workspace-match.js";

const NAMES = ["Billing dashboard", "paseo", "main"];

function agent(title: string | null) {
  return { title };
}

describe("matchArchivedWorkspace", () => {
  it("matches on the workspace's own names without naming an agent", () => {
    const match = matchArchivedWorkspace({
      query: "billing",
      names: NAMES,
      agents: [agent("Billing audit")],
    });

    expect(match).toEqual({ matchClass: "word", agents: [] });
  });

  it("matches through an agent's title together with the names", () => {
    const audit = agent("Invoice audit");
    const match = matchArchivedWorkspace({
      query: "billing audit",
      names: NAMES,
      agents: [agent("Notes"), audit],
    });

    expect(match).toEqual({ matchClass: "word", agents: [audit] });
  });

  it("lists matched agents closest first, keeping their order on a tie", () => {
    const inside = agent("Reaudit");
    const first = agent("Audit invoices");
    const second = agent("Audit receipts");
    const match = matchArchivedWorkspace({
      query: "audit",
      names: NAMES,
      agents: [inside, first, second],
    });

    expect(match).toEqual({ matchClass: "word", agents: [first, second, inside] });
  });

  it("returns null when neither the names nor any agent match", () => {
    expect(
      matchArchivedWorkspace({ query: "receipts", names: NAMES, agents: [agent(null)] }),
    ).toBeNull();
  });
});
