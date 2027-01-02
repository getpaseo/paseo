import {
  BottomSheetModal as GorhomBottomSheetModal,
  type BottomSheetModalProps,
  type BottomSheetBackdropProps,
  useBottomSheetInternal,
} from "@gorhom/bottom-sheet";
import React from "react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDismissibleOverlay } from "@/components/ui/overlay-dismissal";
import { useRetainedPanelActive } from "@/components/retained-panel";
import type { ElementRef, ReactNode } from "react";
import { systemBackPress } from "@/components/ui/system-back-press";
import {
  type BottomSheetController,
  createBottomSheetVisibilityTracker,
} from "./visibility-tracker";
import {
  BottomSheetScope,
  type AttachSheetContentDrag,
  type SheetContentDragGesture,
} from "@/components/ui/bottom-sheet-scope";
import { runOnJS, useAnimatedReaction, useSharedValue } from "react-native-reanimated";
import { SheetBackdrop, type SheetBackdropPress } from "./sheet-backdrop";

// Gorhom animates every open, close and snap with `animationConfigs`, so zero duration removes the
// travel. `animateOnMount` stays on: a sheet that skips its open animation starts already at the
// open index and never reports it, and the visibility tracker only holds Android Back once it has
// heard that index. The preset sets both, so a caller's own value for either cannot undo it.
const NO_MOTION = { animateOnMount: true, animationConfigs: { duration: 0 } } as const;

type GorhomBottomSheetModalMethods = ElementRef<typeof GorhomBottomSheetModal>;

/**
 * Re-establishes React context on the far side of the portal.
 *
 * `@gorhom/portal` is not a React portal. It stores the element and a host elsewhere in the tree
 * renders it, so context resolves at the *host's* position: everything provided between
 * `PortalProvider` (see `app/_layout.tsx`) and this sheet is invisible to its content. React
 * cannot copy contexts reflectively, so the only way across is to render the providers again —
 * with values captured out here, where they are still readable.
 *
 * Write it as a closure over what you already have:
 *
 * ```tsx
 * const contextBridge = useCallback<ContextBridge>(
 *   (content) => <ThingContext.Provider value={thing}>{content}</ThingContext.Provider>,
 *   [thing],
 * );
 * ```
 */
export type ContextBridge = (children: ReactNode) => ReactNode;

type IsolatedBottomSheetModalProps = Omit<
  BottomSheetModalProps,
  "enableDismissOnClose" | "stackBehavior" | "children" | "backdropComponent"
> & {
  /**
   * Whether closing (drag, backdrop, Back) also dismisses, which unmounts the content. Default
   * true: the owner hears `onDismiss` and drops its state. Pass `false` for a sheet whose close the
   * owner may veto: it parks at index -1 with its content mounted, the owner hears `onClosed`,
   * and either snaps it back or unmounts it, which dismisses it from the stack.
   */
  enableDismissOnClose?: boolean;
  /**
   * Nodes only. Gorhom also accepts a render function, but nothing here uses it and a bridge
   * would have to reach around it.
   */
  children?: ReactNode;
  /**
   * False makes the backdrop inert and nothing else: the owner also turns off
   * `enablePanDownToClose` and consumes Back. Default true.
   */
  backdropDismissible?: boolean;
  /**
   * Called on backdrop press instead of auto-dismissing when `backdropDismissible` is false,
   * so the owner can run pre-dismiss confirmation while keeping the sheet mounted.
   */
  onBackdropPress?: () => void;
  presentation?: "push" | "replace";
  /**
   * `none` keeps the sheet in the app-wide stack but never moves it: it appears in place and
   * closes in place. For a host whose content fades itself, such as a wide dialog, whose dim and
   * card would otherwise ride the slide together. Default `slide`.
   */
  motion?: "slide" | "none";
  /** Show a dismissible backdrop. Its interaction belongs to the modal stack. */
  backdropOpacity?: number;
  /**
   * Required, and `null` is a real answer: a sheet that needs nothing from its call site should
   * have to say so. The failure it prevents is invisible until someone adds a `useContext` deep
   * inside the sheet and it throws on device only.
   */
  contextBridge: ContextBridge | null;
  /**
   * Runs when a close animation settles at the closed detent, whoever started it.
   *
   * Gorhom reports that through `onChange(-1)`, but skips `onChange` when its index bookkeeping
   * already reads -1. An interrupted mount animation leaves it there, so the next close ends where
   * it began and the owner never hears about it. Watch this signal, not `onChange`, when a close
   * the owner may veto still has to reach the owner.
   */
  onClosed?: () => void;
};

function backdropPressBehavior(
  backdropDismissible: boolean,
  enableDismissOnClose: boolean,
): SheetBackdropPress {
  if (!backdropDismissible) return "none";
  return enableDismissOnClose ? "dismiss" : "close";
}

export type IsolatedBottomSheetModalRef = GorhomBottomSheetModalMethods;

export const IsolatedBottomSheetModal = forwardRef<
  IsolatedBottomSheetModalRef,
  IsolatedBottomSheetModalProps
>(function IsolatedBottomSheetModal(props, ref) {
  // Gorhom puts this ref into its provider queue and reads `.current` for stack operations.
  // A callback ref accepts the handle but leaves that queue unable to dismiss or restore it.
  const modalRef = useRef<GorhomBottomSheetModalMethods>(null);
  useImperativeHandle(
    ref,
    () => ({
      present: (...args) => modalRef.current?.present(...args),
      dismiss: (...args) => modalRef.current?.dismiss(...args),
      snapToIndex: (...args) => modalRef.current?.snapToIndex(...args),
      snapToPosition: (...args) => modalRef.current?.snapToPosition(...args),
      expand: (...args) => modalRef.current?.expand(...args),
      collapse: (...args) => modalRef.current?.collapse(...args),
      close: (...args) => modalRef.current?.close(...args),
      forceClose: (...args) => modalRef.current?.forceClose(...args),
    }),
    [],
  );
  const {
    children,
    presentation = "push",
    motion = "slide",
    contextBridge,
    backdropOpacity,
    backdropDismissible = true,
    onBackdropPress,
    enableDismissOnClose = true,
    onClosed,
    waitFor,
    simultaneousHandlers,
    ...bottomSheetProps
  } = props;
  // State, not a ref the child fills in: Gorhom builds its pan once per `waitFor`, and RNGH reads
  // the ref's handler tag only then. Registering hands Gorhom a new `waitFor`, so a drag that
  // mounts after the sheet (content still loading) still gets the relation.
  const [contentDragGesture, setContentDragGesture] = useState<SheetContentDragGesture>();
  const attachContentDrag = useCallback<AttachSheetContentDrag>((gesture) => {
    setContentDragGesture(gesture);
    return () => setContentDragGesture((current) => (current === gesture ? undefined : current));
  }, []);
  // RNGH Android's shouldBeCancelledByActiveHandler treats a waiting ancestor's raw ACTIVE
  // state as ownership and cancels its child at activation. Simultaneity lets the child activate;
  // waitFor still keeps the sheet stationary until the child fails.
  const contentDragHandlers = useMemo(() => {
    if (!contentDragGesture) return { waitFor, simultaneousHandlers };
    return {
      waitFor: [...(waitFor ? [waitFor].flat() : []), contentDragGesture],
      simultaneousHandlers: [
        ...(simultaneousHandlers ? [simultaneousHandlers].flat() : []),
        contentDragGesture,
      ],
    };
  }, [contentDragGesture, waitFor, simultaneousHandlers]);
  const renderBackdrop = useCallback(
    (backdropProps: BottomSheetBackdropProps) => (
      <SheetBackdrop
        {...backdropProps}
        opacity={backdropOpacity}
        pressBehavior={backdropPressBehavior(backdropDismissible, enableDismissOnClose)}
        onPress={onBackdropPress}
      />
    ),
    [backdropOpacity, backdropDismissible, enableDismissOnClose, onBackdropPress],
  );
  const modal = (
    <GorhomBottomSheetModal
      {...bottomSheetProps}
      {...(motion === "none" ? NO_MOTION : null)}
      ref={modalRef}
      enableDismissOnClose={enableDismissOnClose}
      stackBehavior={presentation}
      backdropComponent={backdropOpacity === undefined ? undefined : renderBackdrop}
      waitFor={contentDragHandlers.waitFor}
      simultaneousHandlers={contentDragHandlers.simultaneousHandlers}
    >
      <BottomSheetScope attachContentDrag={attachContentDrag}>
        {onClosed ? <SheetCloseSignal onClosed={onClosed} /> : null}
        {contextBridge ? contextBridge(children) : children}
      </BottomSheetScope>
    </GorhomBottomSheetModal>
  );

  return modal;
});

/**
 * Reports a close animation that settles at the closed detent — the signal Gorhom only routes
 * through `onChange(-1)`, which it drops when the sheet's current index already reads -1.
 *
 * `animatedAnimationState.nextIndex` is -1 for the whole close animation and undefined once it
 * completes. The settled position then tells a real close from a spring back and an interruption.
 */
function SheetCloseSignal({ onClosed }: { onClosed: () => void }) {
  const { animatedAnimationState, animatedDetentsState, animatedPosition } =
    useBottomSheetInternal();
  const closing = useSharedValue(false);
  useAnimatedReaction(
    () => {
      const { nextIndex } = animatedAnimationState.get();
      if (nextIndex === -1) return -1;
      return nextIndex === undefined ? 0 : 1;
    },
    (phase, previousPhase) => {
      if (phase === -1) {
        closing.value = true;
        return;
      }
      if (phase === 1) {
        closing.value = false;
        return;
      }
      if (previousPhase !== -1 || !closing.value) return;
      closing.value = false;
      const closedPosition = animatedDetentsState.get().closedDetentPosition;
      if (closedPosition === undefined) return;
      if (Math.abs(animatedPosition.value - closedPosition) < 1) runOnJS(onClosed)();
    },
    [animatedAnimationState, animatedDetentsState, animatedPosition, onClosed],
  );
  return null;
}

/**
 * Keeps a sheet out of the tree until it first opens, then in it until its dismissal completes:
 * render the sheet while `mounted`, and call `release` once it has dismissed. A sheet whose panel
 * leaves the screen or whose optional `resetKey` changes is dropped at once without triggering a
 * render-phase retry when already closed.
 */
export function useSheetPresence(open: boolean, resetKey?: string) {
  const [held, setHeld] = useState<{ active: boolean; key: string | undefined }>({
    active: open,
    key: open ? resetKey : undefined,
  });
  const isHeld = held.active && held.key === resetKey;
  // A closed sheet has nothing to take down, so it doesn't follow its panel either.
  const panelActive = useRetainedPanelActive({ subscribe: open || isHeld });
  const mounted = panelActive && (open || isHeld);
  const nextKey = mounted ? resetKey : undefined;
  if (held.active !== mounted || (mounted && held.key !== nextKey)) {
    setHeld({ active: mounted, key: nextKey });
  }
  const release = useCallback(() => setHeld({ active: false, key: undefined }), []);
  return { mounted, release };
}

/**
 * Shared dismissal lifecycle for surfaces that render as either a bottom sheet or a popover:
 * - In sheet mode, holds the sheet mounted via `useSheetPresence` until `handleSheetDismissed` runs,
 *   which releases the hold and invokes `onDismissed`.
 * - In popover mode, invokes `onDismissed` once an open active popover closes.
 */
export function useOverlayDismissal({
  open,
  active = true,
  isSheet,
  onDismissed,
}: {
  open: boolean;
  active?: boolean;
  isSheet: boolean;
  onDismissed?: () => void;
}) {
  const { mounted, release } = useSheetPresence(isSheet && open);
  const onDismissedRef = useRef(onDismissed);
  onDismissedRef.current = onDismissed;
  const wasPopoverOpenRef = useRef(false);

  useEffect(() => {
    if (isSheet) {
      wasPopoverOpenRef.current = false;
      return;
    }
    if (open && active) {
      wasPopoverOpenRef.current = true;
    } else if (wasPopoverOpenRef.current) {
      wasPopoverOpenRef.current = false;
      onDismissedRef.current?.();
    }
  }, [active, isSheet, open]);

  const handleSheetDismissed = useCallback(() => {
    release();
    onDismissedRef.current?.();
  }, [release]);

  return { sheetMounted: mounted, handleSheetDismissed };
}

export function useIsolatedBottomSheetVisibility({
  visible,
  isEnabled,
  onClose,
  onBack,
  onDismissed,
  handlesBack = true,
}: {
  visible: boolean;
  isEnabled?: boolean;
  /** False while the sheet stays up without answering Back or dismissal, as a held dialog does. */
  handlesBack?: boolean;
  onClose: () => void;
  /** Offered Android Back before it closes the sheet; returns true when it handled the press. */
  onBack?: () => boolean;
  /** Runs after the sheet has finished dismissing. */
  onDismissed?: () => void;
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  const tracker = useMemo(
    () =>
      createBottomSheetVisibilityTracker({
        onClose: () => onCloseRef.current(),
        backPress: systemBackPress,
        onBack: () => onBackRef.current?.() ?? false,
      }),
    [],
  );

  const setSheetRef = useCallback(
    (instance: IsolatedBottomSheetModalRef | null) => {
      tracker.attachController(instance as BottomSheetController | null);
    },
    [tracker],
  );

  const handleSheetChange = useCallback(
    (index: number) => tracker.handleSheetIndexChange(index),
    [tracker],
  );

  const onDismissedRef = useRef(onDismissed);
  onDismissedRef.current = onDismissed;
  const handleSheetDismiss = useCallback(() => {
    tracker.handleSheetDismiss();
    onDismissedRef.current?.();
  }, [tracker]);

  useEffect(() => {
    tracker.syncDesired({ visible, isEnabled, handlesBack });
  }, [handlesBack, isEnabled, tracker, visible]);
  useDismissibleOverlay(visible && isEnabled !== false && handlesBack, onClose);

  return {
    sheetRef: setSheetRef,
    handleSheetChange,
    handleSheetDismiss,
  };
}

export { SheetVisibleFrame, useBottomSheetSafeAreaPaddingStyle } from "./visible-frame";
export { getBottomSheetVisibleContentHeight } from "./visible-frame-layout";
export { systemBackPress, type BackPressSource } from "@/components/ui/system-back-press";
export { SheetHostScope } from "./host-scope";
