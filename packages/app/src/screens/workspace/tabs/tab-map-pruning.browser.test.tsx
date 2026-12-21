import React, { act, type SetStateAction } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasStaleMapKey, pruneMapToKeys, usePruneStaleTabKeys } from "./tab-map-pruning";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function Harness({
  map,
  setMap,
  expectedKeys,
}: {
  map: Map<string, number>;
  setMap: (action: SetStateAction<Map<string, number>>) => void;
  expectedKeys: ReadonlySet<string>;
}) {
  usePruneStaleTabKeys(map, setMap, expectedKeys);
  return null;
}

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(async () => {
  await act(async () => root.render(null));
});

describe("tab map pruning", () => {
  it("reports and prunes only stale keys while preserving the input map when clean", () => {
    const clean = new Map([
      ["a", 1],
      ["b", 2],
    ]);
    const expected = new Set(["a", "b"]);
    expect(hasStaleMapKey(clean, expected)).toBe(false);
    expect(pruneMapToKeys(clean, expected)).toBe(clean);

    const withStale = new Map([
      ["a", 1],
      ["stale", 9],
      ["b", 2],
    ]);
    expect(hasStaleMapKey(withStale, expected)).toBe(true);
    expect([...pruneMapToKeys(withStale, expected).entries()]).toEqual([
      ["a", 1],
      ["b", 2],
    ]);
  });

  it("skips setState when equivalent key sets change identity and prunes once per removal", async () => {
    const setMap = vi.fn<(action: SetStateAction<Map<string, number>>) => void>();
    const initialMap = new Map([
      ["a", 1],
      ["b", 2],
    ]);

    const render = async (map: Map<string, number>, keys: string[]) => {
      await act(async () => {
        root.render(<Harness map={map} setMap={setMap} expectedKeys={new Set(keys)} />);
      });
    };

    await render(initialMap, ["a", "b"]);
    expect(setMap).not.toHaveBeenCalled();

    // Fresh Set instances with equivalent keys must never request a pruning update.
    for (let i = 0; i < 25; i += 1) {
      await render(initialMap, ["a", "b"]);
    }
    expect(setMap).not.toHaveBeenCalled();

    // Removing "a" schedules a single pruning update whose updater preserves queued writes.
    await render(initialMap, ["b"]);
    expect(setMap).toHaveBeenCalledTimes(1);
    const updater = setMap.mock.calls[0]![0];
    expect(typeof updater).toBe("function");
    if (typeof updater === "function") {
      const withQueuedWrite = new Map([
        ["a", 1],
        ["b", 99],
      ]);
      const pruned = updater(withQueuedWrite);
      expect([...pruned.entries()]).toEqual([["b", 99]]);
      // Once clean, the updater returns the original map reference unchanged.
      const alreadyClean = new Map([["b", 2]]);
      expect(updater(alreadyClean)).toBe(alreadyClean);
    }

    // Re-rendering with the pruned map and fresh equivalent key sets schedules no further updates.
    setMap.mockClear();
    const prunedMap = new Map([["b", 2]]);
    await render(prunedMap, ["b"]);
    await render(prunedMap, ["b"]);
    expect(setMap).not.toHaveBeenCalled();
  });
});
