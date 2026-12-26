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
  let mounts = 0;
  let unmounts = 0;
  const events: SheetEvent[] = [];
  let latestOnChange: ((index: number) => void) | undefined;
  let latestOnDismiss: (() => void) | undefined;

  function putPortal(next: ReactNode) {
    portalNode = next;
    for (const listener of listeners) listener();
  }

  return {
    putPortal,
    readPortal: () => portalNode,
    subscribePortal(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    recordMount() {
      mounts += 1;
    },
    recordUnmount() {
      unmounts += 1;
    },
    recordEvent(type: SheetEvent) {
      events.push(type);
    },
    setCallbacks(
      onChange: ((index: number) => void) | undefined,
      onDismiss: (() => void) | undefined,
    ) {
      latestOnChange = onChange;
      latestOnDismiss = onDismiss;
    },
    /** Gorhom reports the sheet reached a detent. */
    emitChange(index: number) {
      latestOnChange?.(index);
    },
    /** Gorhom reports the sheet finished dismissing. */
    emitDismiss() {
      putPortal(null);
      latestOnDismiss?.();
    },
    get stats() {
      return { mounts, unmounts, events: [...events] };
    },
    reset() {
      portalNode = null;
      listeners.clear();
      mounts = 0;
      unmounts = 0;
      events.length = 0;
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
  React.useEffect(() => {
    sheetRecorder.putPortal(children);
  }, [children]);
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
    onChange,
    onDismiss,
  }: {
    children?: ReactNode;
    onChange?: (index: number) => void;
    onDismiss?: () => void;
  },
  ref,
) {
  const [presented, setPresented] = useState(false);
  sheetRecorder.setCallbacks(onChange, onDismiss);
  React.useEffect(() => {
    sheetRecorder.recordMount();
    return () => sheetRecorder.recordUnmount();
  }, []);
  useImperativeHandle(
    ref,
    () => ({
      present: () => {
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
    [],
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
