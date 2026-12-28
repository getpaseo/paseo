/**
 * @vitest-environment jsdom
 */
import React, { StrictMode, Suspense, act, startTransition, use, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { useKeyedObject, useKeyedState } from "./use-keyed-state";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
});

const mountedRoots = new Set<Root>();

function mountTestRoot() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.add(root);
  return { root, container };
}

afterEach(() => {
  act(() => {
    for (const root of mountedRoots) root.unmount();
    mountedRoots.clear();
  });
  document.body.innerHTML = "";
});

const addOne = (n: number) => n + 1;
const addTwo = (n: number) => n + 2;
const addThree = (n: number) => n + 3;
const subFive = (n: number) => n - 5;
const appendTwo = (s: string) => `${s}+2`;

describe("useKeyedState", () => {
  it("switches keys in a single render pass when idle", () => {
    let renders = 0;
    let observed = "";

    function Probe({ itemKey, initial }: { itemKey: string; initial: string }) {
      renders += 1;
      const [value] = useKeyedState(itemKey, initial);
      observed = value;
      return null;
    }

    const { root } = mountTestRoot();
    act(() => root.render(<Probe itemKey="a" initial="init-a" />));
    expect(renders).toBe(1);
    expect(observed).toBe("init-a");

    renders = 0;
    act(() => root.render(<Probe itemKey="b" initial="init-b" />));
    expect(renders).toBe(1);
    expect(observed).toBe("init-b");

    renders = 0;
    act(() => root.render(<Probe itemKey="c" initial="init-c" />));
    expect(renders).toBe(1);
    expect(observed).toBe("init-c");
  });

  it("switches keys in a single render pass even after the previous key was updated, and handles rapid A -> B -> A oscillation", () => {
    let renders = 0;
    let observed = "";
    let setLatest!: React.Dispatch<React.SetStateAction<string>>;

    function Probe({ itemKey, initial }: { itemKey: string; initial: string }) {
      renders += 1;
      const [value, setValue] = useKeyedState(itemKey, initial);
      observed = value;
      setLatest = setValue;
      return null;
    }

    const { root } = mountTestRoot();
    act(() => root.render(<Probe itemKey="a" initial="init-a" />));
    act(() => setLatest("dirty-a"));
    expect(observed).toBe("dirty-a");

    renders = 0;
    act(() => root.render(<Probe itemKey="b" initial="init-b" />));
    expect(renders).toBe(1);
    expect(observed).toBe("init-b");

    // Returning to A without touching B must not leak A's earlier override.
    renders = 0;
    act(() => root.render(<Probe itemKey="a" initial="init-a" />));
    expect(renders).toBe(1);
    expect(observed).toBe("init-a");
  });

  it("supports functional updaters across batched calls and immediately after a key change", () => {
    let observed = 0;
    let setLatest!: React.Dispatch<React.SetStateAction<number>>;
    let incrementOnLayoutKey: string | null = null;

    function Probe({ itemKey, initial }: { itemKey: string; initial: number }) {
      const [value, setValue] = useKeyedState(itemKey, initial);
      observed = value;
      setLatest = setValue;
      useLayoutEffect(() => {
        if (incrementOnLayoutKey === itemKey) {
          incrementOnLayoutKey = null;
          setValue(addOne);
        }
      }, [itemKey, setValue]);
      return null;
    }

    const { root } = mountTestRoot();
    act(() => root.render(<Probe itemKey="a" initial={10} />));
    act(() => {
      setLatest(addTwo);
      setLatest(addThree);
    });
    expect(observed).toBe(15);

    // Functional updater fired in layout immediately on key change must see B's initial, not A's 15.
    incrementOnLayoutKey = "b";
    act(() => root.render(<Probe itemKey="b" initial={100} />));
    expect(observed).toBe(101);
  });

  it("returns to the idle slot when updated back to initial and bails out of commits on no-op updates", () => {
    let renders = 0;
    let commits = 0;
    let observed = 0;
    let setLatest!: React.Dispatch<React.SetStateAction<number>>;

    function Probe({ itemKey, initial }: { itemKey: string; initial: number }) {
      renders += 1;
      const [value, setValue] = useKeyedState(itemKey, initial);
      observed = value;
      setLatest = setValue;
      useLayoutEffect(() => {
        commits += 1;
      });
      return null;
    }

    const { root } = mountTestRoot();
    act(() => root.render(<Probe itemKey="a" initial={0} />));
    renders = 0;
    commits = 0;

    act(() => setLatest(0));
    expect(renders).toBe(0);
    expect(commits).toBe(0);

    act(() => setLatest(5));
    expect(renders).toBe(1);
    expect(commits).toBe(1);
    expect(observed).toBe(5);

    commits = 0;
    act(() => setLatest(5));
    expect(commits).toBe(0);

    act(() => setLatest(subFive));
    expect(observed).toBe(0);

    // Once back at initial (idle slot), setting initial again bails out without committing.
    commits = 0;
    act(() => setLatest(0));
    expect(commits).toBe(0);

    renders = 0;
    act(() => root.render(<Probe itemKey="b" initial={0} />));
    expect(renders).toBe(1);
    expect(observed).toBe(0);
  });

  it("ignores setters made for an earlier key without rerendering the current key", () => {
    let renders = 0;
    let observed = "";
    let setLatest!: React.Dispatch<React.SetStateAction<string>>;

    function Probe({ itemKey, initial }: { itemKey: string; initial: string }) {
      renders += 1;
      const [value, setValue] = useKeyedState(itemKey, initial);
      observed = value;
      setLatest = setValue;
      return null;
    }

    const { root } = mountTestRoot();
    act(() => root.render(<Probe itemKey="a" initial="init-a" />));
    const setForA = setLatest;

    act(() => root.render(<Probe itemKey="b" initial="init-b" />));
    renders = 0;

    act(() => setForA("late-from-a"));
    expect(renders).toBe(0);
    expect(observed).toBe("init-b");

    // Returning to A starts a new visit; the stale setter from Visit 1 still does nothing.
    act(() => root.render(<Probe itemKey="a" initial="init-a" />));
    renders = 0;
    act(() => setForA("very-late-from-a1"));
    expect(renders).toBe(0);
    expect(observed).toBe("init-a");
  });

  it("preserves captured initial across same-key rerenders (fresh arrays and changing initial)", () => {
    let observedArray: readonly string[] = [];
    let observedDebounced = "";
    let setDebounced!: React.Dispatch<React.SetStateAction<string>>;

    function Probe({ itemKey, query }: { itemKey: string; query: string }) {
      const [list] = useKeyedState<readonly string[]>(itemKey, []);
      const [debounced, set] = useKeyedState(itemKey, query);
      observedArray = list;
      observedDebounced = debounced;
      setDebounced = set;
      return null;
    }

    const { root } = mountTestRoot();
    act(() => root.render(<Probe itemKey="a" query="" />));
    const firstArray = observedArray;
    expect(observedDebounced).toBe("");

    // Changing `query` under the same key must keep captured initial until setter fires.
    act(() => root.render(<Probe itemKey="a" query="typed" />));
    expect(observedArray).toBe(firstArray);
    expect(observedDebounced).toBe("");

    act(() => setDebounced("typed"));
    expect(observedDebounced).toBe("typed");
  });

  it("handles Object.is edge cases (NaN, -0 vs +0, undefined)", () => {
    let observedKeyVal: number | undefined;
    let setVal!: React.Dispatch<React.SetStateAction<number | undefined>>;

    function Probe({
      itemKey,
      initial,
    }: {
      itemKey: number | undefined;
      initial: number | undefined;
    }) {
      const [value, set] = useKeyedState<number | undefined, number | undefined>(itemKey, initial);
      observedKeyVal = value;
      setVal = set;
      return null;
    }

    const { root } = mountTestRoot();
    act(() => root.render(<Probe itemKey={Number.NaN} initial={Number.NaN} />));
    expect(Number.isNaN(observedKeyVal)).toBe(true);

    act(() => setVal(42));
    expect(observedKeyVal).toBe(42);

    // Same NaN key must NOT reset state.
    act(() => root.render(<Probe itemKey={Number.NaN} initial={Number.NaN} />));
    expect(observedKeyVal).toBe(42);

    // Updating back to NaN matches Object.is(NaN, NaN).
    act(() => setVal(Number.NaN));
    expect(Number.isNaN(observedKeyVal)).toBe(true);

    // +0 vs -0 keys are distinct under Object.is.
    act(() => root.render(<Probe itemKey={0} initial={0} />));
    act(() => setVal(-0));
    expect(Object.is(observedKeyVal, -0)).toBe(true);

    act(() => root.render(<Probe itemKey={-0} initial={undefined} />));
    expect(observedKeyVal).toBeUndefined();

    act(() => setVal(1));
    expect(observedKeyVal).toBe(1);
    act(() => setVal(undefined));
    expect(observedKeyVal).toBeUndefined();
  });

  it("does not trigger extra render retries in React StrictMode", () => {
    let renders = 0;
    let observed = "";
    let setLatest!: React.Dispatch<React.SetStateAction<string>>;

    function Probe({ itemKey, initial }: { itemKey: string; initial: string }) {
      renders += 1;
      const [value, setValue] = useKeyedState(itemKey, initial);
      observed = value;
      setLatest = setValue;
      return null;
    }

    const { root } = mountTestRoot();
    act(() =>
      root.render(
        <StrictMode>
          <Probe itemKey="a" initial="init-a" />
        </StrictMode>,
      ),
    );
    expect(renders).toBe(2);
    expect(observed).toBe("init-a");

    renders = 0;
    act(() =>
      root.render(
        <StrictMode>
          <Probe itemKey="b" initial="init-b" />
        </StrictMode>,
      ),
    );
    // StrictMode invokes render twice for a single pass; render-phase setState would invoke 4 times.
    expect(renders).toBe(2);
    expect(observed).toBe("init-b");

    act(() => setLatest("edited-b"));
    expect(observed).toBe("edited-b");

    renders = 0;
    act(() =>
      root.render(
        <StrictMode>
          <Probe itemKey="c" initial="init-c" />
        </StrictMode>,
      ),
    );
    expect(renders).toBe(2);
    expect(observed).toBe("init-c");
  });

  it("preserves committed state if a concurrent transition to another key aborts", async () => {
    let committed = "";
    let setLatest!: React.Dispatch<React.SetStateAction<string>>;
    let resolvePending!: () => void;
    const pendingPromise = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });

    function SuspendForB({ itemKey }: { itemKey: string }) {
      if (itemKey === "b") {
        use(pendingPromise);
      }
      return null;
    }

    function Probe({ itemKey, initial }: { itemKey: string; initial: string }) {
      const [value, setValue] = useKeyedState(itemKey, initial);
      setLatest = setValue;
      useLayoutEffect(() => {
        committed = value;
      });
      return (
        <>
          <span>{value}</span>
          <SuspendForB itemKey={itemKey} />
        </>
      );
    }

    const { root, container } = mountTestRoot();
    let triggerTransition!: (nextKey: string) => void;
    let rerenderHost!: () => void;

    function Host() {
      const [itemKey, setItemKey] = React.useState("a");
      const [, bump] = React.useState(0);
      triggerTransition = (nextKey: string) => {
        startTransition(() => setItemKey(nextKey));
      };
      rerenderHost = () => bump((n) => n + 1);
      return (
        <Suspense fallback={null}>
          <Probe itemKey={itemKey} initial={`init-${itemKey}`} />
        </Suspense>
      );
    }

    await act(async () => root.render(<Host />));
    await act(async () => setLatest("edited-a"));
    expect(container.textContent).toBe("edited-a");
    expect(committed).toBe("edited-a");

    // Start a transition to "b" which suspends and does not commit.
    await act(async () => triggerTransition("b"));
    expect(container.textContent).toBe("edited-a");

    // Abort back to "a" and force a commit on "a" before "b" resolves.
    await act(async () => {
      triggerTransition("a");
      rerenderHost();
    });
    expect(container.textContent).toBe("edited-a");
    expect(committed).toBe("edited-a");

    // Further updates on "a" continue to see "edited-a".
    await act(async () => setLatest(appendTwo));
    expect(container.textContent).toBe("edited-a+2");
    expect(committed).toBe("edited-a+2");

    await act(async () => {
      resolvePending();
    });
  });

  it("commits the newer initial value if a suspended switch to B retries with updated inputs before B commits", async () => {
    let committed = "";
    let resolvePending!: () => void;
    const pendingPromise = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });

    function SuspendOnOld({ label }: { label: string }) {
      if (label === "old") {
        use(pendingPromise);
      }
      return null;
    }

    function Probe({ itemKey, initial }: { itemKey: string; initial: string }) {
      const [value] = useKeyedState(itemKey, initial);
      useLayoutEffect(() => {
        committed = value;
      });
      return (
        <>
          <span>{value}</span>
          <SuspendOnOld label={initial} />
        </>
      );
    }

    const { root, container } = mountTestRoot();
    let startOldTransition!: () => void;
    let renderNewUrgently!: () => void;

    function Host() {
      const [state, setState] = React.useState({ itemKey: "a", initial: "init-a" });
      startOldTransition = () => {
        startTransition(() => setState({ itemKey: "b", initial: "old" }));
      };
      renderNewUrgently = () => {
        setState({ itemKey: "b", initial: "new" });
      };
      return (
        <Suspense fallback={null}>
          <Probe itemKey={state.itemKey} initial={state.initial} />
        </Suspense>
      );
    }

    await act(async () => root.render(<Host />));
    expect(committed).toBe("init-a");

    await act(async () => startOldTransition());
    expect(committed).toBe("init-a");

    await act(async () => {
      renderNewUrgently();
      resolvePending();
    });
    expect(container.textContent).toBe("new");
    expect(committed).toBe("new");
  });
});

describe("useKeyedObject", () => {
  it("switches keys in a single render pass and allocates once per key", () => {
    let renders = 0;
    let creations = 0;
    let observed: { id: number } | null = null;

    function Probe({ itemKey }: { itemKey: string }) {
      renders += 1;
      observed = useKeyedObject(itemKey, () => {
        creations += 1;
        return { id: creations };
      });
      return null;
    }

    const { root } = mountTestRoot();
    act(() => root.render(<Probe itemKey="a" />));
    const objA1 = observed;
    expect(renders).toBe(1);
    expect(creations).toBe(1);

    // Same key keeps the exact object reference.
    renders = 0;
    act(() => root.render(<Probe itemKey="a" />));
    expect(renders).toBe(1);
    expect(creations).toBe(1);
    expect(observed).toBe(objA1);

    // Switching key executes 1 render pass and creates a new object.
    renders = 0;
    act(() => root.render(<Probe itemKey="b" />));
    const objB = observed;
    expect(renders).toBe(1);
    expect(creations).toBe(2);
    expect(objB).not.toBe(objA1);

    // Returning to A after B committed creates a fresh object.
    renders = 0;
    act(() => root.render(<Probe itemKey="a" />));
    expect(renders).toBe(1);
    expect(creations).toBe(3);
    expect(observed).not.toBe(objA1);
  });

  it("does not trigger extra render retries in React StrictMode and preserves the committed object", () => {
    let renders = 0;
    let creations = 0;
    let committed: { id: number } | null = null;

    function Probe({ itemKey }: { itemKey: string }) {
      renders += 1;
      const obj = useKeyedObject(itemKey, () => {
        creations += 1;
        return { id: creations };
      });
      useLayoutEffect(() => {
        committed = obj;
      });
      return null;
    }

    const { root } = mountTestRoot();
    act(() =>
      root.render(
        <StrictMode>
          <Probe itemKey="a" />
        </StrictMode>,
      ),
    );
    const objA = committed;
    expect(renders).toBe(2);

    // Same-key rerender keeps the committed object without calling create again.
    const creationsAfterA = creations;
    renders = 0;
    act(() =>
      root.render(
        <StrictMode>
          <Probe itemKey="a" />
        </StrictMode>,
      ),
    );
    expect(renders).toBe(2);
    expect(creations).toBe(creationsAfterA);
    expect(committed).toBe(objA);

    renders = 0;
    act(() =>
      root.render(
        <StrictMode>
          <Probe itemKey="b" />
        </StrictMode>,
      ),
    );
    expect(renders).toBe(2);
    expect(committed).not.toBe(objA);
  });

  it("preserves the committed object if a concurrent transition to another key aborts", async () => {
    let creations = 0;
    let committed: { id: number } | null = null;
    let resolvePending!: () => void;
    const pendingPromise = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });

    function SuspendForB({ itemKey }: { itemKey: string }) {
      if (itemKey === "b") {
        use(pendingPromise);
      }
      return null;
    }

    function Probe({ itemKey }: { itemKey: string }) {
      const obj = useKeyedObject(itemKey, () => {
        creations += 1;
        return { id: creations };
      });
      useLayoutEffect(() => {
        committed = obj;
      });
      return <SuspendForB itemKey={itemKey} />;
    }

    const { root } = mountTestRoot();
    let triggerTransition!: (nextKey: string) => void;
    let rerenderHost!: () => void;

    function Host() {
      const [itemKey, setItemKey] = React.useState("a");
      const [, bump] = React.useState(0);
      triggerTransition = (nextKey: string) => {
        startTransition(() => setItemKey(nextKey));
      };
      rerenderHost = () => bump((n) => n + 1);
      return (
        <Suspense fallback={null}>
          <Probe itemKey={itemKey} />
        </Suspense>
      );
    }

    await act(async () => root.render(<Host />));
    const objA = committed;
    expect(creations).toBe(1);

    await act(async () => triggerTransition("b"));
    await act(async () => {
      triggerTransition("a");
      rerenderHost();
    });
    expect(committed).toBe(objA);

    await act(async () => {
      resolvePending();
    });
  });

  it("commits the newer created object if a suspended switch to B retries with updated inputs before B commits", async () => {
    let committed: { label: string } | null = null;
    let resolvePending!: () => void;
    const pendingPromise = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });

    function SuspendOnOld({ label }: { label: string }) {
      if (label === "old") {
        use(pendingPromise);
      }
      return null;
    }

    function Probe({ itemKey, label }: { itemKey: string; label: string }) {
      const obj = useKeyedObject(itemKey, () => ({ label }));
      useLayoutEffect(() => {
        committed = obj;
      });
      return <SuspendOnOld label={label} />;
    }

    const { root } = mountTestRoot();
    let startOldTransition!: () => void;
    let renderNewUrgently!: () => void;

    function Host() {
      const [state, setState] = React.useState({ itemKey: "a", label: "init-a" });
      startOldTransition = () => {
        startTransition(() => setState({ itemKey: "b", label: "old" }));
      };
      renderNewUrgently = () => {
        setState({ itemKey: "b", label: "new" });
      };
      return (
        <Suspense fallback={null}>
          <Probe itemKey={state.itemKey} label={state.label} />
        </Suspense>
      );
    }

    await act(async () => root.render(<Host />));
    expect(committed).toEqual({ label: "init-a" });

    await act(async () => startOldTransition());
    expect(committed).toEqual({ label: "init-a" });

    await act(async () => {
      renderNewUrgently();
      resolvePending();
    });
    expect(committed).toEqual({ label: "new" });
  });
});
