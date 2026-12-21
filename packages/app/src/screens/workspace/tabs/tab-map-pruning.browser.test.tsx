import React, { act, type SetStateAction, useCallback, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { usePruneStaleTabKeys } from "./tab-map-pruning";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let committedMap = new Map<string, number>();
let pruneDispatches = 0;

function Harness({
  expectedKeys,
  queueWrite,
}: {
  expectedKeys: ReadonlySet<string>;
  queueWrite?: { key: string; value: number } | null;
}) {
  const [map, setMap] = useState(
    () =>
      new Map([
        ["a", 1],
        ["b", 2],
      ]),
  );
  const trackedSetMap = useCallback((action: SetStateAction<Map<string, number>>) => {
    pruneDispatches += 1;
    setMap(action);
  }, []);

  useLayoutEffect(() => {
    if (!queueWrite) return;
    setMap((current) => {
      const next = new Map(current);
      next.set(queueWrite.key, queueWrite.value);
      return next;
    });
  }, [queueWrite]);

  usePruneStaleTabKeys(map, trackedSetMap, expectedKeys);
  committedMap = map;
  return null;
}

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(async () => {
  pruneDispatches = 0;
  committedMap = new Map();
  await act(async () => root.render(null));
});

describe("usePruneStaleTabKeys", () => {
  it("skips setState for fresh equivalent key sets and preserves queued writes when pruning", async () => {
    const render = async (keys: string[], queueWrite?: { key: string; value: number } | null) => {
      await act(async () => {
        root.render(<Harness expectedKeys={new Set(keys)} queueWrite={queueWrite} />);
      });
    };

    await render(["a", "b"]);
    expect(pruneDispatches).toBe(0);
    expect([...committedMap.entries()]).toEqual([
      ["a", 1],
      ["b", 2],
    ]);

    // Fresh Set instances with equivalent keys must never request a pruning update.
    for (let i = 0; i < 25; i += 1) {
      await render(["a", "b"]);
    }
    expect(pruneDispatches).toBe(0);

    // Queue a write to retained key "b" in the same commit that removes "a":
    // pruning must run once, drop "a", and keep the queued write b=99.
    await render(["b"], { key: "b", value: 99 });
    expect(pruneDispatches).toBe(1);
    expect([...committedMap.entries()]).toEqual([["b", 99]]);

    // Subsequent equivalent key sets after pruning must schedule zero further updates.
    pruneDispatches = 0;
    await render(["b"]);
    await render(["b"]);
    expect(pruneDispatches).toBe(0);
    expect([...committedMap.entries()]).toEqual([["b", 99]]);
  });
});
