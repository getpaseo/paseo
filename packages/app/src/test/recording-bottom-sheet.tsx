/**
 * A stand-in for Gorhom's modal and portal that records each sheet's lifecycle, for unit tests of
 * when a sheet is in the tree. The real library cannot load outside Metro. Like the real modal, it
 * draws nothing until presented and sends its content through a portal, which loses context.
 *
 * Install it in a test file with:
 *
 *   vi.mock("@gorhom/portal", async () => (await import("@/test/recording-bottom-sheet")).portalModule);
 *   vi.mock("@gorhom/bottom-sheet", async () =>
 *     (await import("@/test/recording-bottom-sheet")).bottomSheetModule);
 */
import React, { useImperativeHandle, useState, useSyncExternalStore, type ReactNode } from "react";

type SheetEvent = "present" | "dismiss";

function createRecorder() {
  const listeners = new Set<() => void>();
  let portalNode: ReactNode = null;
  let portalOwner: symbol | null = null;
  let mounts = 0;
  let unmounts = 0;
  const events: SheetEvent[] = [];
  let callbackOwner: symbol | null = null;
  let latestOnChange: ((index: number) => void) | undefined;
  let latestOnDismiss: (() => void) | undefined;

  function putPortal(next: ReactNode, owner: symbol | null = null) {
    portalNode = next;
    portalOwner = next === null ? null : owner;
    for (const listener of listeners) listener();
  }

  return {
    initialIndex: undefined as number | undefined,
    putPortal,
    clearPortal(owner: symbol) {
      if (portalOwner !== owner) return;
      putPortal(null);
    },
    readPortal: () => portalNode,
    subscribePortal(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    recordMount() {
      mounts += 1;
    },
    recordUnmount(owner: symbol) {
      unmounts += 1;
      if (callbackOwner === owner) {
        callbackOwner = null;
        latestOnChange = undefined;
        latestOnDismiss = undefined;
      }
    },
    recordEvent(type: SheetEvent) {
      events.push(type);
    },
    setCallbacks(
      owner: symbol,
      onChange: ((index: number) => void) | undefined,
      onDismiss: (() => void) | undefined,
    ) {
      callbackOwner = owner;
      latestOnChange = onChange;
      latestOnDismiss = onDismiss;
    },
    /** Gorhom reports the sheet reached a detent. */
    emitChange(index: number) {
      latestOnChange?.(index);
    },
    /** Gorhom reports the sheet finished dismissing. */
    emitDismiss() {
      const onDismiss = latestOnDismiss;
      putPortal(null);
      onDismiss?.();
    },
    get stats() {
      return { mounts, unmounts, events: [...events] };
    },
    reset() {
      this.initialIndex = undefined;
      portalNode = null;
      portalOwner = null;
      listeners.clear();
      mounts = 0;
      unmounts = 0;
      events.length = 0;
      callbackOwner = null;
      latestOnChange = undefined;
      latestOnDismiss = undefined;
    },
  };
}

export const sheetRecorder = createRecorder();

/** Draws whatever the portal holds, from its own place in the tree. */
export function PortalProbe() {
  const node = useSyncExternalStore(
    sheetRecorder.subscribePortal,
    sheetRecorder.readPortal,
    sheetRecorder.readPortal,
  );
  return <div data-portal-probe>{node}</div>;
}

function Portal({ children }: { children?: ReactNode }) {
  const ownerRef = React.useRef<symbol | null>(null);
  if (!ownerRef.current) ownerRef.current = Symbol("portal");
  React.useEffect(() => {
    const owner = ownerRef.current!;
    sheetRecorder.putPortal(children, owner);
  }, [children]);
  React.useEffect(() => {
    const owner = ownerRef.current!;
    return () => sheetRecorder.clearPortal(owner);
  }, []);
  return null;
}

export const portalModule = {
  Portal,
  PortalHost: () => null,
  PortalProvider: ({ children }: { children?: ReactNode }) => children,
};

const noop = () => {};
const shared = (value: unknown) => ({ get: () => value, value, modify: noop });

const BottomSheetModal = React.forwardRef(function BottomSheetModal(
  {
    children,
    index,
    onChange,
    onDismiss,
  }: {
    children?: ReactNode;
    index?: number;
    onChange?: (index: number) => void;
    onDismiss?: () => void;
  },
  ref,
) {
  const [presented, setPresented] = useState(false);
  const ownerRef = React.useRef<symbol | null>(null);
  if (!ownerRef.current) ownerRef.current = Symbol("modal");
  sheetRecorder.setCallbacks(ownerRef.current, onChange, onDismiss);
  React.useEffect(() => {
    const owner = ownerRef.current!;
    sheetRecorder.recordMount();
    return () => sheetRecorder.recordUnmount(owner);
  }, []);
  useImperativeHandle(
    ref,
    () => ({
      present: () => {
        sheetRecorder.initialIndex = index;
        sheetRecorder.recordEvent("present");
        setPresented(true);
      },
      dismiss: () => {
        sheetRecorder.recordEvent("dismiss");
        setPresented(false);
      },
      snapToIndex: noop,
      snapToPosition: noop,
      expand: noop,
      collapse: noop,
      close: noop,
      forceClose: noop,
    }),
    [index],
  );
  return presented ? <Portal>{children}</Portal> : null;
});

export const bottomSheetModule = {
  KEYBOARD_STATUS: { SHOWN: "SHOWN" },
  BottomSheetModalProvider: ({ children }: { children?: ReactNode }) => children,
  BottomSheetBackdrop: () => null,
  BottomSheetHandle: () => null,
  BottomSheetScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  BottomSheetTextInput: () => null,
  useBottomSheetGestureHandlers: () => ({
    handlePanGestureHandler: {
      handleOnStart: noop,
      handleOnChange: noop,
      handleOnEnd: noop,
      handleOnFinalize: noop,
    },
  }),
  BottomSheetModal,
  useBottomSheetInternal: () => ({
    animatedDetentsState: shared({ detents: [0] }),
    animatedKeyboardState: shared({ heightWithinContainer: 0, status: "HIDDEN" }),
    animatedLayoutState: shared({ containerHeight: 844, handleHeight: 24 }),
    animatedPosition: shared(0),
    enableDynamicSizing: true,
  }),
  useBottomSheetModal: () => ({ dismiss: noop }),
  useBottomSheet: () => ({ close: noop }),
  useBottomSheetModalInternal: () => ({ hostName: "recorder" }),
};
