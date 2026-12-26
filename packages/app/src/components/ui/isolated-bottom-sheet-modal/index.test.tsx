/**
 * @vitest-environment jsdom
 */
import React, { act, createContext, useContext, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A faithful stand-in for `@gorhom/portal`: it renders *nothing* where it sits and hands its
 * element to a host somewhere else in the tree, which is what makes the real thing lose context.
 * A passthrough fake would keep context and quietly pass every test in this file — which is
 * exactly what happened, and why the menu sheet shipped broken.
 */
const portalStore = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let node: React.ReactNode = null;
  return {
    put(next: React.ReactNode) {
      node = next;
      for (const listener of listeners) listener();
    },
    read: () => node,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset() {
      node = null;
      listeners.clear();
    },
  };
});

vi.mock("@gorhom/portal", () => ({
  Portal: ({ children }: { children?: React.ReactNode }) => {
    React.useEffect(() => {
      portalStore.put(children);
    }, [children]);
    return null;
  },
  PortalHost: () => React.createElement("div", { "data-host": true }),
}));

/** Every `waitFor` Gorhom received, in render order. Gorhom rebuilds its content pan per value. */
const sheetWaitFor = vi.hoisted(() => [] as unknown[]);
const sheetSimultaneousHandlers = vi.hoisted(() => [] as unknown[]);
/** How each `present()` reached its open detent: how long it travelled, and whether it reported. */
const presentations = vi.hoisted(
  () => [] as { travelMs: number | "default"; reportedOpen: boolean }[],
);

vi.mock("@gorhom/bottom-sheet", async () => {
  const { Portal } = await import("@gorhom/portal");
  return {
    BottomSheetModalProvider: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", { "data-bottom-sheet-provider": true }, children),
    BottomSheetModal: React.forwardRef(
      (
        {
          children,
          stackBehavior,
          animateOnMount,
          animationConfigs,
          onChange,
          waitFor,
          simultaneousHandlers,
        }: {
          children?: React.ReactNode;
          stackBehavior?: string;
          animateOnMount?: boolean;
          animationConfigs?: { duration?: number };
          onChange?: (index: number) => void;
          waitFor?: unknown;
          simultaneousHandlers?: unknown;
        },
        ref,
      ) => {
        // Gorhom 5.2.14 starts a sheet that skips its mount animation already at the open index, so
        // it never reports that index. Any other open animation ends with `onChange(0)`.
        React.useImperativeHandle(
          ref,
          () => ({
            present: () => {
              const reportedOpen = animateOnMount !== false;
              presentations.push({
                travelMs: animationConfigs?.duration ?? "default",
                reportedOpen,
              });
              if (reportedOpen) onChange?.(0);
            },
          }),
          [animateOnMount, animationConfigs, onChange],
        );
        sheetWaitFor.push(waitFor);
        sheetSimultaneousHandlers.push(simultaneousHandlers);
        return React.createElement(
          Portal,
          null,
          React.createElement("div", { "data-stack-behavior": stackBehavior }, children),
        );
      },
    ),
  };
});

import { IsolatedBottomSheetModal, type ContextBridge, type IsolatedBottomSheetModalRef } from ".";
import { useAnimatedLayout } from "@gorhom/bottom-sheet/src/hooks/useAnimatedLayout";
import {
  useAttachSheetContentDrag,
  useIsInsideBottomSheet,
  type SheetContentDragGesture,
} from "@/components/ui/bottom-sheet-scope";

/** Renders whatever the portal is currently holding, from its own place in the tree. */
function PortalHostProbe() {
  const node = useSyncExternalStore(portalStore.subscribe, portalStore.read, portalStore.read);
  return <div data-portal-host>{node}</div>;
}

const LabelContext = createContext("unbridged");

function Label() {
  return <div data-label={useContext(LabelContext)} />;
}

function BottomSheetScopeProbe() {
  return <div data-inside-bottom-sheet={useIsInsideBottomSheet().toString()} />;
}

describe("IsolatedBottomSheetModal presentation", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    portalStore.reset();
  });

  function stackBehaviors(): (string | null)[] {
    return Array.from(container.querySelectorAll("[data-stack-behavior]")).map((node) =>
      node.getAttribute("data-stack-behavior"),
    );
  }

  it("defaults sibling top-level sheets to push instead of replacing by React ancestry", () => {
    act(() => {
      root.render(
        <>
          <IsolatedBottomSheetModal contextBridge={null}>Settings</IsolatedBottomSheetModal>
          <PortalHostProbe />
        </>,
      );
    });
    expect(stackBehaviors()).toEqual(["push"]);

    act(() => {
      root.render(
        <>
          <IsolatedBottomSheetModal contextBridge={null}>Diagnostic</IsolatedBottomSheetModal>
          <PortalHostProbe />
        </>,
      );
    });
    expect(stackBehaviors()).toEqual(["push"]);
  });

  it("only replaces when the callsite asks for replacement", () => {
    act(() => {
      root.render(
        <>
          <IsolatedBottomSheetModal presentation="replace" contextBridge={null}>
            Selector
          </IsolatedBottomSheetModal>
          <PortalHostProbe />
        </>,
      );
    });

    expect(stackBehaviors()).toEqual(["replace"]);
  });
});

describe("IsolatedBottomSheetModal motion", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    presentations.length = 0;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    portalStore.reset();
  });

  /** Presents a sheet the way the visibility tracker does and returns the indexes it reported. */
  function presentSheet(motion?: "slide" | "none") {
    const onChange = vi.fn<(index: number) => void>();
    const ref = React.createRef<IsolatedBottomSheetModalRef>();
    act(() => {
      root.render(
        <>
          <IsolatedBottomSheetModal
            ref={ref}
            contextBridge={null}
            motion={motion}
            onChange={onChange}
          >
            Dialog
          </IsolatedBottomSheetModal>
          <PortalHostProbe />
        </>,
      );
    });
    act(() => ref.current?.present());
    return onChange.mock.calls.map(([index]) => index);
  }

  it("a motionless dialog still reports that it opened, which Android Back depends on", () => {
    expect(presentSheet("none")).toEqual([0]);
  });

  it("a motionless dialog does not travel to its open position", () => {
    presentSheet("none");
    expect(presentations).toEqual([{ travelMs: 0, reportedOpen: true }]);
  });

  it("a sliding sheet keeps Gorhom's own travel", () => {
    expect(presentSheet()).toEqual([0]);
    expect(presentations).toEqual([{ travelMs: "default", reportedOpen: true }]);
  });
});

describe("IsolatedBottomSheetModal context bridging", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    portalStore.reset();
  });

  function renderSheet(contextBridge: ContextBridge | null) {
    act(() => {
      root.render(
        <>
          <LabelContext.Provider value="from callsite">
            <IsolatedBottomSheetModal contextBridge={contextBridge}>
              <Label />
            </IsolatedBottomSheetModal>
          </LabelContext.Provider>
          {/* Outside the provider, standing in for the app-root portal host. */}
          <PortalHostProbe />
        </>,
      );
    });
    return container.querySelector("[data-label]")?.getAttribute("data-label");
  }

  it("loses callsite context without a bridge", () => {
    expect(renderSheet(null)).toBe("unbridged");
  });

  it("carries callsite context across the portal when bridged", () => {
    const bridge: ContextBridge = (children) => (
      <LabelContext.Provider value="from callsite">{children}</LabelContext.Provider>
    );
    expect(renderSheet(bridge)).toBe("from callsite");
  });

  it("marks content rendered through the modal as inside a bottom sheet", () => {
    act(() => {
      root.render(
        <>
          <BottomSheetScopeProbe />
          <IsolatedBottomSheetModal contextBridge={null}>
            <BottomSheetScopeProbe />
          </IsolatedBottomSheetModal>
          <PortalHostProbe />
        </>,
      );
    });

    expect(
      Array.from(container.querySelectorAll("[data-inside-bottom-sheet]")).map((node) =>
        node.getAttribute("data-inside-bottom-sheet"),
      ),
    ).toEqual(["false", "true"]);
  });
});

describe("bottom sheet layout subscription", () => {
  it("stops updating a dismissed sheet when the window resizes", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    let layout: ReturnType<typeof useAnimatedLayout> | undefined;
    const viewport = document.documentElement;
    const originalWidth = Object.getOwnPropertyDescriptor(viewport, "clientWidth");
    function resize(width: number) {
      Object.defineProperty(viewport, "clientWidth", { configurable: true, value: width });
      act(() => window.dispatchEvent(new Event("resize")));
    }
    function LayoutProbe() {
      layout = useAnimatedLayout(undefined, 0, 0);
      return null;
    }
    try {
      act(() => root.render(<LayoutProbe />));
      if (!layout) throw new Error("Sheet layout did not mount");
      const mountedLayout = layout;
      resize(640);
      expect(mountedLayout.get().window.width).toBe(640);
      act(() => root.render(null));
      resize(960);
      expect(mountedLayout.get().window.width).toBe(640);
    } finally {
      act(() => root.unmount());
      if (originalWidth) Object.defineProperty(viewport, "clientWidth", originalWidth);
      else Reflect.deleteProperty(viewport, "clientWidth");
    }
  });
});

describe("IsolatedBottomSheetModal content drag", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    sheetWaitFor.length = 0;
    sheetSimultaneousHandlers.length = 0;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    portalStore.reset();
  });

  const dragGesture: SheetContentDragGesture = { current: undefined };

  function ContentDrag() {
    const attach = useAttachSheetContentDrag();
    React.useEffect(() => attach?.(dragGesture), [attach]);
    return null;
  }

  function renderSheet(
    content: React.ReactNode,
    handlers: Pick<
      React.ComponentProps<typeof IsolatedBottomSheetModal>,
      "waitFor" | "simultaneousHandlers"
    > = {},
  ) {
    act(() => {
      root.render(
        <>
          <IsolatedBottomSheetModal contextBridge={null} {...handlers}>
            {content}
          </IsolatedBottomSheetModal>
          <PortalHostProbe />
        </>,
      );
    });
  }

  it("makes the sheet wait for a content drag that mounts after it, until it unmounts", () => {
    renderSheet(null);
    expect(sheetWaitFor.at(-1)).toBeUndefined();

    renderSheet(<ContentDrag />);
    expect(sheetSimultaneousHandlers.at(-1)).toEqual([dragGesture]);
    expect(sheetWaitFor.at(-1)).toEqual([dragGesture]);

    renderSheet(null);
    expect(sheetWaitFor.at(-1)).toBeUndefined();
    expect(sheetSimultaneousHandlers.at(-1)).toBeUndefined();
  });

  it.each([false, true])(
    "preserves supplied relations when a content drag mounts and unmounts (array=%s)",
    (array) => {
      const waiting = React.createRef<React.ComponentType>();
      const simultaneous = React.createRef<React.ComponentType>();
      const handlers = {
        waitFor: array ? [waiting] : waiting,
        simultaneousHandlers: array ? [simultaneous] : simultaneous,
      };
      renderSheet(<ContentDrag />, handlers);
      expect(sheetWaitFor.at(-1)).toEqual([waiting, dragGesture]);
      expect(sheetSimultaneousHandlers.at(-1)).toEqual([simultaneous, dragGesture]);
      renderSheet(null, handlers);
      expect(sheetWaitFor.at(-1)).toBe(handlers.waitFor);
      expect(sheetSimultaneousHandlers.at(-1)).toBe(handlers.simultaneousHandlers);
    },
  );
});

// Load the real vendored implementations at runtime without typechecking Gorhom's entire source
// tree (its hooks barrel reaches upstream files that don't compile under the app's TS settings).
const gorhomSource = "@gorhom/bottom-sheet/src";
const { default: BottomSheetDraggableView } = await import(
  `${gorhomSource}/components/bottomSheetDraggableView/BottomSheetDraggableView`
);
const { BottomSheetInternalContext } = await import(`${gorhomSource}/contexts/internal`);
const { BottomSheetDraggableContext, BottomSheetGestureHandlersContext } = await import(
  `${gorhomSource}/contexts/gesture`
);
const rnghSource = "react-native-gesture-handler/src";
const { extractGestureRelations } = await import(
  `${rnghSource}/handlers/gestures/GestureDetector/utils`
);
import { Gesture, type GestureType } from "react-native-gesture-handler";

const noGestureWork = () => {};
const gestureHandlerContext = {
  contentPanGestureHandler: {
    handleOnStart: noGestureWork,
    handleOnChange: noGestureWork,
    handleOnEnd: noGestureWork,
    handleOnFinalize: noGestureWork,
  },
  handlePanGestureHandler: {
    handleOnStart: noGestureWork,
    handleOnChange: noGestureWork,
    handleOnEnd: noGestureWork,
    handleOnFinalize: noGestureWork,
  },
};
function dragInternalContext(relations: SheetContentDragGesture | SheetContentDragGesture[]) {
  return {
    enableContentPanningGesture: true,
    waitFor: relations,
    simultaneousHandlers: relations,
  };
}

describe("bottom sheet native drag relations", () => {
  it.each([false, true])(
    "resolves both relations through the real content pan (array=%s)",
    (array) => {
      const container = document.createElement("div");
      const root = createRoot(container);
      const child = Gesture.Pan();
      child.handlerTag = 42;
      const ref = { current: child };
      const relations = array ? [ref] : ref;
      let resolved: ReturnType<typeof extractGestureRelations> | undefined;
      const internal = dragInternalContext(relations);
      function Probe() {
        const pan = useContext(BottomSheetDraggableContext) as GestureType | null;
        if (pan) resolved = extractGestureRelations(pan);
        return null;
      }
      try {
        act(() =>
          root.render(
            <BottomSheetInternalContext.Provider value={internal}>
              <BottomSheetGestureHandlersContext.Provider value={gestureHandlerContext}>
                <BottomSheetDraggableView>
                  <Probe />
                </BottomSheetDraggableView>
              </BottomSheetGestureHandlersContext.Provider>
            </BottomSheetInternalContext.Provider>,
          ),
        );
        expect(resolved?.waitFor).toEqual([42]);
        expect(resolved?.simultaneousHandlers).toEqual([42]);
      } finally {
        act(() => root.unmount());
      }
    },
  );
});
