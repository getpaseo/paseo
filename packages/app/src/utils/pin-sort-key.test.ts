import {
  MAX_WORKSPACE_PIN_SORT_KEY_LENGTH,
  WorkspacePinSortKeySchema,
} from "@getpaseo/protocol/workspace-pin-sort-key";
import { describe, expect, it } from "vitest";
import { compareCodeUnits, pinSortKeyBetween, planPinSortKeys } from "./pin-sort-key";

const now = "2026-03-05T00:00:00.000Z";
const yesterday = "2026-03-04T00:00:00.000Z";

function plan(current: { id: string; key: string }[], desiredIds: string[], movedId?: string) {
  return planPinSortKeys({ current, desiredIds, movedId, now, hiddenIds: new Set() });
}

function apply(current: { id: string; key: string }[], changes: ReadonlyMap<string, string>) {
  return current
    .map(({ id, key }) => ({ id, key: changes.get(id) ?? key }))
    .sort((a, b) => compareCodeUnits(b.key, a.key) || compareCodeUnits(a.id, b.id));
}

describe("pinned workspace sort keys", () => {
  it.each([
    [null, "!"],
    [null, yesterday],
    [yesterday, now],
    [yesterday, `${yesterday}O`],
    [`${yesterday}~`, now],
    ["a", "a  !"],
    ["~", null],
  ])("creates a printable key strictly between %s and %s", (lower, upper) => {
    const key = pinSortKeyBetween(lower, upper)!;
    expect(WorkspacePinSortKeySchema.safeParse(key).success).toBe(true);
    if (lower !== null) expect(key > lower).toBe(true);
    if (upper !== null) expect(key < upper).toBe(true);
  });

  it("uses the clock at the top and stays before the next timestamp when the clock ties or trails", () => {
    const older = { id: "older", key: "2026-03-02T00:00:00.000Z" };
    const newer = { id: "newer", key: yesterday };
    expect(plan([newer, older], [older.id, newer.id], older.id)).toEqual(
      new Map([[older.id, now]]),
    );
    const future = { ...newer, key: "2026-03-05T00:00:00.002Z" };
    const futureKey = plan([future, older], [older.id, future.id], older.id).get(older.id)!;
    expect(futureKey > future.key).toBe(true);
    expect(futureKey < "2026-03-05T00:00:00.003Z").toBe(true);
    const tiedKey = plan([{ ...newer, key: now }, older], [older.id, newer.id], older.id).get(
      older.id,
    )!;
    expect(tiedKey.startsWith(now)).toBe(true);
    expect(tiedKey < "2026-03-05T00:00:00.001Z").toBe(true);
  });

  it("rebalances a tied or exhausted interval and retains every row's desired position", () => {
    const full = `${yesterday}${"~".repeat(MAX_WORKSPACE_PIN_SORT_KEY_LENGTH - yesterday.length)}`;
    for (const [upper, lower] of [
      [yesterday, yesterday],
      [full, full.slice(0, -1) + "}"],
    ]) {
      const current = [
        { id: "a", key: upper! },
        { id: "b", key: lower! },
        { id: "c", key: "0" },
      ];
      const desired = ["a", "c", "b"];
      const changes = plan(current, desired, "c");
      expect(changes.size).toBe(3);
      expect(apply(current, changes).map(({ id }) => id)).toEqual(desired);
      for (const key of changes.values())
        expect(WorkspacePinSortKeySchema.safeParse(key).success).toBe(true);
    }
  });

  it("reproduces seeded random sequences of drags with a single write per ordinary move", () => {
    let state = 0x9ab635cf;
    const randomIndex = (length: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * length);
    };
    let current = Array.from({ length: 31 }, (_, index) => ({
      id: `pin-${index}`,
      key: new Date(Date.parse(yesterday) - index).toISOString(),
    }));
    let rebalances = 0;
    for (let round = 0; round < 2_000; round++) {
      const desired = current.map(({ id }) => id);
      const from = randomIndex(desired.length);
      const to = randomIndex(desired.length);
      const [moved] = desired.splice(from, 1);
      desired.splice(to, 0, moved!);
      const changes = plan(current, desired, moved);
      if (changes.size === 1) expect([...changes.keys()]).toEqual([moved]);
      else if (from === to) expect(changes.size).toBe(0);
      else rebalances++;
      for (const key of changes.values()) {
        expect(WorkspacePinSortKeySchema.safeParse(key).success).toBe(true);
        expect(key < "2026-03-05T00:00:00.001Z").toBe(true);
      }
      current = apply(current, changes);
      expect(current.map(({ id }) => id)).toEqual(desired);
    }
    expect(rebalances).toBeLessThan(3);
  });
});
