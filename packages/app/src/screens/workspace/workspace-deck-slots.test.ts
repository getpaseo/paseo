import { describe, expect, it } from "vitest";
import { resolveResourceBudgets } from "@/constants/resource-budget-tables";
import { resolveWorkspaceDeckSlots } from "@/screens/workspace/workspace-deck-slots";
import { workspaceRef } from "@/workspace/ref";

const first = workspaceRef("server", "first");
const second = workspaceRef("server", "second");

function slotsFor(isNative: boolean) {
  return resolveWorkspaceDeckSlots(
    resolveResourceBudgets({ isNative }).workspaceDeckRetentionLimit,
  );
}

describe("workspace deck slots", () => {
  it("rebinds one slot to each workspace on a phone or tablet", () => {
    const slots = slotsFor(true);

    expect(slots.maxMountedWorkspaces).toBe(1);
    expect(slots.deckSlotKey(second)).toBe(slots.deckSlotKey(first));
  });

  it("gives each workspace its own slot where several are retained", () => {
    const slots = slotsFor(false);

    expect(slots.maxMountedWorkspaces).toBeGreaterThan(1);
    expect(slots.deckSlotKey(second)).not.toBe(slots.deckSlotKey(first));
  });
});
