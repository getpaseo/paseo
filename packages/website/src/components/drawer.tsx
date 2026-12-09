import { AnimatePresence, motion, type Transition, useReducedMotion } from "framer-motion";
import { X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { ghostControlClass } from "~/components/controls";

const BACKDROP_HIDDEN = { opacity: 0 };
const BACKDROP_SHOWN = { opacity: 1 };
const DRAWER_TRANSITION: Transition = { duration: 0.2, ease: [0.22, 0.61, 0.36, 1] };
const INSTANT_TRANSITION: Transition = { duration: 0 };

const PANEL_VARIANTS = {
  left: {
    initial: { x: "-100%" },
    animate: { x: 0 },
    exit: { x: "-100%" },
  },
  right: {
    initial: { x: "100%" },
    animate: { x: 0 },
    exit: { x: "100%" },
  },
} as const;

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (element) => element.offsetParent !== null || element.getClientRects().length > 0,
  );
}

interface SlideOverDrawerProps {
  open: boolean;
  onClose: () => void;
  side?: "left" | "right";
  label: string;
  closeLabel: string;
  header?: ReactNode;
  children: ReactNode;
  id?: string;
  returnFocusTo?: React.RefObject<HTMLElement | null>;
}

/**
 * Accessible slide-over drawer rendered in a portal with focus trapping,
 * Escape and backdrop dismissal, and background scroll lock.
 */
export function SlideOverDrawer({
  open,
  onClose,
  side = "right",
  label,
  closeLabel,
  header,
  children,
  id,
  returnFocusTo,
}: SlideOverDrawerProps) {
  const reduceMotion = useReducedMotion() === true;
  const panelRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;

    const root = document.documentElement;
    const body = document.body;
    const prevRootOverflow = root.style.overflow;
    const prevBodyOverflow = body.style.overflow;
    const prevBodyPaddingRight = body.style.paddingRight;
    const scrollbarWidth = window.innerWidth - root.clientWidth;

    root.style.overflow = "hidden";
    body.style.overflow = "hidden";
    if (scrollbarWidth > 0) {
      body.style.paddingRight = `${scrollbarWidth}px`;
    }

    const focusFrame = window.requestAnimationFrame(() => {
      closeButtonRef.current?.focus();
    });
    const returnTarget = returnFocusTo?.current ?? previousFocusRef.current;

    return () => {
      window.cancelAnimationFrame(focusFrame);
      root.style.overflow = prevRootOverflow;
      body.style.overflow = prevBodyOverflow;
      body.style.paddingRight = prevBodyPaddingRight;

      if (returnTarget && document.contains(returnTarget)) {
        returnTarget.focus();
      }
    };
  }, [open, returnFocusTo]);

  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        // A menu inside the drawer takes Escape first and marks it handled.
        if (event.defaultPrevented) return;
        event.preventDefault();
        onClose();
        return;
      }

      if (event.key !== "Tab" || !panelRef.current) return;
      const focusable = getFocusableElements(panelRef.current);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !panelRef.current.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !panelRef.current.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  const handleBackdropClick = useCallback(() => {
    onClose();
  }, [onClose]);

  if (typeof document === "undefined") return null;

  const transition = reduceMotion ? INSTANT_TRANSITION : DRAWER_TRANSITION;
  const variants = PANEL_VARIANTS[side];
  const sideClasses =
    side === "left" ? "left-0 border-r border-hairline" : "right-0 border-l border-hairline";

  return createPortal(
    <AnimatePresence>
      {open ? (
        <div className="fixed inset-0 z-50">
          <motion.div
            initial={BACKDROP_HIDDEN}
            animate={BACKDROP_SHOWN}
            exit={BACKDROP_HIDDEN}
            transition={transition}
            onClick={handleBackdropClick}
            aria-hidden="true"
            className="fixed inset-0 bg-overlay-backdrop backdrop-blur-[2px]"
          />
          <motion.div
            ref={panelRef}
            id={id}
            role="dialog"
            aria-modal="true"
            aria-label={label}
            initial={variants.initial}
            animate={variants.animate}
            exit={variants.exit}
            transition={transition}
            className={`fixed inset-y-0 flex w-full max-w-[20rem] flex-col bg-background text-foreground shadow-2xl ${sideClasses}`}
          >
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-hairline px-5 py-4">
              <div className="min-w-0 flex-1">{header}</div>
              <button
                ref={closeButtonRef}
                type="button"
                onClick={onClose}
                aria-label={closeLabel}
                className={`-mr-2 ${ghostControlClass()}`}
              >
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto overscroll-contain px-5 py-5">{children}</div>
          </motion.div>
        </div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
