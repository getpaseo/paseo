import { useHydrated, useNavigate } from "@tanstack/react-router";
import { AnimatePresence, motion, type Transition } from "framer-motion";
import { Check } from "lucide-react";
import {
  createContext,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

const MENU_HIDDEN = { opacity: 0, y: -4 };
const MENU_SHOWN = { opacity: 1, y: 0 };
const MENU_TRANSITION: Transition = { duration: 0.15, ease: "easeOut" };

const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"]';

/** The closest the menu comes to the edge of the screen. */
const VIEWPORT_MARGIN = 8;

/** Which item takes focus when the menu opens: the checked one, or an end the arrow key named. */
type OpenFocus = "current" | "first" | "last";

/** Closes the menu and hands focus back to its button. */
const DismissMenu = createContext<() => void>(() => {});

/**
 * A button and the menu that drops from it. It follows the menu button pattern: arrows move
 * between items, Escape and outside presses close it.
 */
export function Menu({
  buttonLabel,
  button,
  buttonClassName,
  menuLabel,
  menuClassName,
  className,
  children,
}: {
  buttonLabel: string;
  button: ReactNode;
  buttonClassName: string;
  menuLabel: string;
  /** Where the menu hangs below the button, and how wide it is. */
  menuClassName: string;
  className: string;
  children: ReactNode;
}) {
  const hydrated = useHydrated();
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [openFocus, setOpenFocus] = useState<OpenFocus | null>(null);
  const open = openFocus !== null;

  const close = useCallback(() => setOpenFocus(null), []);
  const dismiss = useCallback(() => {
    close();
    triggerRef.current?.focus();
  }, [close]);

  // The menu can hang past the edge of a narrow screen.
  useLayoutEffect(() => {
    if (open && menuRef.current) keepInViewport(menuRef.current);
  }, [open]);

  useEffect(() => {
    if (!openFocus) return;
    focusOnOpen(menuItems(menuRef.current), openFocus);
  }, [openFocus]);

  useEffect(() => {
    if (!open) return;
    function closeOnOutsidePress(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) close();
    }
    document.addEventListener("pointerdown", closeOnOutsidePress);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePress);
  }, [open, close]);

  const toggle = useCallback(() => setOpenFocus((current) => (current ? null : "current")), []);

  const onTriggerKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setOpenFocus(event.key === "ArrowDown" ? "first" : "last");
    }
  }, []);

  const onMenuKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const items = menuItems(menuRef.current);
      const index = items.indexOf(document.activeElement as HTMLElement);
      const moveTo = (next: number) => {
        event.preventDefault();
        items[(next + items.length) % items.length]?.focus();
      };
      switch (event.key) {
        case "ArrowDown":
          return moveTo(index + 1);
        case "ArrowUp":
          return moveTo(index - 1);
        case "Home":
          return moveTo(0);
        case "End":
          return moveTo(items.length - 1);
        case " ":
          event.preventDefault();
          items[index]?.click();
          return;
        case "Escape":
          event.preventDefault();
          dismiss();
          return;
        case "Tab":
          close();
          return;
      }
    },
    [close, dismiss],
  );

  return (
    <div ref={rootRef} className={className}>
      <button
        ref={triggerRef}
        type="button"
        disabled={!hydrated}
        aria-label={buttonLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={toggle}
        onKeyDown={onTriggerKeyDown}
        className={buttonClassName}
      >
        {button}
      </button>
      <DismissMenu.Provider value={dismiss}>
        <AnimatePresence>
          {open && (
            <motion.div
              ref={menuRef}
              id={menuId}
              role="menu"
              aria-label={menuLabel}
              onKeyDown={onMenuKeyDown}
              initial={MENU_HIDDEN}
              animate={MENU_SHOWN}
              exit={MENU_HIDDEN}
              transition={MENU_TRANSITION}
              className={`absolute top-full z-50 mt-1.5 flex flex-col gap-0.5 rounded-lg border border-border bg-card p-1 text-left shadow-[0_14px_36px_-8px_var(--color-popover-shadow)] ${menuClassName}`}
            >
              {children}
            </motion.div>
          )}
        </AnimatePresence>
      </DismissMenu.Provider>
    </div>
  );
}

const ITEM_CLASS =
  "flex w-full items-center gap-2.5 whitespace-nowrap rounded-md px-2 py-2 text-left text-sm font-normal outline-none transition-colors focus:bg-muted focus:text-foreground";

function itemClass(checked: boolean | undefined) {
  return `${ITEM_CLASS} ${checked ? "text-foreground" : "text-muted-foreground"}`;
}

function focusOnHover(event: MouseEvent<HTMLElement>) {
  event.currentTarget.focus();
}

function isPlainClick(event: MouseEvent) {
  return !(event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
}

/**
 * A destination in a menu. It is a real link, so it can be opened in a new tab; a plain click
 * switches in place. Passing `checked` makes it one choice of a set, marked when it is current.
 */
export function MenuLink({
  href,
  hrefLang,
  newTab,
  checked,
  children,
}: {
  href: string;
  hrefLang?: string;
  /** For files the router does not render: the link always opens beside this page. */
  newTab?: boolean;
  checked?: boolean;
  children: ReactNode;
}) {
  const dismiss = useContext(DismissMenu);
  const navigate = useNavigate();
  const onClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      if (newTab) return dismiss();
      if (!isPlainClick(event)) return;
      event.preventDefault();
      dismiss();
      void navigate({ href });
    },
    [dismiss, href, navigate, newTab],
  );
  return (
    <a
      href={href}
      hrefLang={hrefLang}
      target={newTab ? "_blank" : undefined}
      rel={newTab ? "noreferrer" : undefined}
      role={checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={checked}
      tabIndex={-1}
      onClick={onClick}
      onMouseEnter={focusOnHover}
      className={itemClass(checked)}
    >
      {children}
      {checked !== undefined && (
        <Check
          size={14}
          aria-hidden="true"
          className={`ml-auto shrink-0 ${checked ? "" : "invisible"}`}
        />
      )}
    </a>
  );
}

/** Something a menu does, without going anywhere. */
export function MenuAction({ onSelect, children }: { onSelect: () => void; children: ReactNode }) {
  const dismiss = useContext(DismissMenu);
  const onClick = useCallback(() => {
    dismiss();
    onSelect();
  }, [dismiss, onSelect]);
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      onClick={onClick}
      onMouseEnter={focusOnHover}
      className={itemClass(undefined)}
    >
      {children}
    </button>
  );
}

function menuItems(menu: HTMLElement | null): HTMLElement[] {
  return menu ? [...menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)] : [];
}

function keepInViewport(menu: HTMLElement) {
  const { left, right } = menu.getBoundingClientRect();
  let shift = 0;
  if (left < VIEWPORT_MARGIN) shift = VIEWPORT_MARGIN - left;
  else if (right > window.innerWidth - VIEWPORT_MARGIN) {
    shift = window.innerWidth - VIEWPORT_MARGIN - right;
  }
  menu.style.translate = `${shift}px 0`;
}

function focusOnOpen(items: HTMLElement[], openFocus: OpenFocus) {
  if (openFocus === "first") return items[0]?.focus();
  if (openFocus === "last") return items.at(-1)?.focus();
  const checked = items.find((item) => item.getAttribute("aria-checked") === "true");
  (checked ?? items[0])?.focus();
}
