import { describe, expect, it } from "vitest";
import { workspaceRef } from "@/workspace/ref";
import { workspaceDeckSlotsFor } from "./workspace-deck-slots";

const FIRST = workspaceRef("srv-deck", "ws-first");
const SECOND = workspaceRef("srv-deck", "ws-second");

describe("workspaceDeckSlotsFor", () => {
  it("rebinds one screen where the platform keeps one workspace mounted", () => {
    const slots = workspaceDeckSlotsFor(1);
    expect(slots.maxMountedWorkspaces).toBe(1);
    expect(slots.deckSlotKey(FIRST)).toBe(slots.deckSlotKey(SECOND));
  });

  it("gives each workspace its own screen where several stay mounted", () => {
    const slots = workspaceDeckSlotsFor(10);
    expect(slots.maxMountedWorkspaces).toBe(10);
    expect(slots.deckSlotKey(FIRST)).not.toBe(slots.deckSlotKey(SECOND));
  });
});
