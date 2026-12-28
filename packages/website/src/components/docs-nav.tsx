import { Link, ScriptOnce, useLocation } from "@tanstack/react-router";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { type DocsNavNode } from "~/docs";
import { splitLocalePath, useLocalizePath } from "~/i18n";

interface NavTreeProps {
  nodes: DocsNavNode[];
  onNavigate?: () => void;
}

const ACTIVE_OPTIONS_EXACT = { exact: true };

/** Rows are dense for a pointer and tall enough for a finger. */
const ROW_CLASS =
  "flex h-[30px] w-full shrink-0 items-center justify-between gap-2 rounded-md pr-2 pl-2.5 text-left text-sm transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-text max-lg:h-10 max-lg:text-[15px] pointer-coarse:h-10";

function nodeContainsHref(node: DocsNavNode, href: string): boolean {
  if (node.type === "page") return node.href === href;
  if (node.type === "group" && node.href === href) return true;
  return node.children.some((child) => nodeContainsHref(child, href));
}

function clsx(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(" ");
}

/** A section's name in the page language; sections are named in the English docs' frontmatter. */
export function useSectionLabel(): (node: DocsNavNode) => string {
  const { t } = useTranslation();
  return useCallback(
    (node: DocsNavNode) =>
      node.type === "category"
        ? t(`docs.categories.${node.label}`, { defaultValue: node.label })
        : node.label,
    [t],
  );
}

const SCROLLER = "[data-docs-nav-scroller]";
const ACTIVE_ROW = "[data-docs-nav-active]";

/** A row this far inside the list's edges is comfortably readable where it is. */
const EDGE_ROOM = 32;

// Runs while the server's HTML is parsed, so the first paint already shows the current page.
const CENTER_BEFORE_PAINT = `(function(){var s=document.currentScript.previousElementSibling;var a=s.querySelector('${ACTIVE_ROW}');if(a)s.scrollTop+=a.getBoundingClientRect().top-s.getBoundingClientRect().top-(s.clientHeight-a.offsetHeight)/2})()`;

/**
 * Centers a row in the sidebar's own scroller; `scrollIntoView` would move the page too. A list
 * that is already on screen only moves when the row is out of comfortable view, so clicking a row
 * does not slide it out from under the pointer.
 */
function centerRow(row: HTMLElement, listOnScreen: boolean) {
  const scroller = row.closest<HTMLElement>(SCROLLER);
  if (!scroller) return;
  const rowBox = row.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  const readable = rowBox.top >= box.top + EDGE_ROOM && rowBox.bottom <= box.bottom - EDGE_ROOM;
  if (listOnScreen && readable) return;
  const smooth = listOnScreen && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  scroller.scrollTo({
    top: scroller.scrollTop + rowBox.top - box.top - (box.height - rowBox.height) / 2,
    behavior: smooth ? "smooth" : "instant",
  });
}

/**
 * The sidebar scrolls independently of the page, so the active entry has to
 * bring itself into view. The entry owns this rather than the layout, because
 * a link inside a collapsed group only mounts once that group opens, and
 * anything watching from above would have to query before that happens.
 */
function useCenterWhenActive(isActive: boolean) {
  const ref = useRef<HTMLAnchorElement>(null);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    if (isActive && ref.current) centerRow(ref.current, mounted.current);
    mounted.current = true;
  }, [isActive]);

  return ref;
}

function PageLink({
  node,
  onNavigate,
}: {
  node: Extract<DocsNavNode, { type: "page" }>;
  onNavigate?: () => void;
}) {
  const location = useLocation();
  const href = useLocalizePath()(node.href);
  const isActive = location.pathname === href;
  const ref = useCenterWhenActive(isActive);

  return (
    <Link
      ref={ref}
      to={href}
      activeOptions={ACTIVE_OPTIONS_EXACT}
      onClick={onNavigate}
      data-docs-nav-active={isActive ? "" : undefined}
      className={clsx(ROW_CLASS, isActive ? "bg-muted text-foreground" : "text-muted-foreground")}
    >
      <span className="truncate">{node.label}</span>
    </Link>
  );
}

function GroupNode({
  node,
  onNavigate,
}: {
  node: Extract<DocsNavNode, { type: "group" }>;
  onNavigate?: () => void;
}) {
  const location = useLocation();
  const localize = useLocalizePath();
  const currentHref = splitLocalePath(location.pathname).path;
  const containsActive = useMemo(() => nodeContainsHref(node, currentHref), [node, currentHref]);
  const isActive = node.href === currentHref;
  const ref = useCenterWhenActive(isActive);
  const [isOpen, setIsOpen] = useState(containsActive);
  const toggle = useCallback(() => setIsOpen((open) => !open), []);

  // Navigating into a group opens it. Navigating away must not close it, or a
  // group you opened to browse collapses the moment you click something else.
  useEffect(() => {
    if (containsActive) setIsOpen(true);
  }, [containsActive]);

  // The row is one target: it takes you to the group's page and opens it.
  // Clicking it again once you are already there collapses it.
  const handleClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      if (isActive) {
        event.preventDefault();
        toggle();
        return;
      }
      setIsOpen(true);
      onNavigate?.();
    },
    [isActive, onNavigate, toggle],
  );

  const hasChildren = node.children.length > 0;
  const Chevron = isOpen ? ChevronDown : ChevronRight;
  const content = (
    <>
      <span className="truncate">{node.label}</span>
      {hasChildren && <Chevron aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />}
    </>
  );
  const rowClassName = clsx(
    ROW_CLASS,
    containsActive ? "text-foreground" : "text-muted-foreground",
    isActive && "bg-muted",
  );

  return (
    <div>
      {node.href === undefined ? (
        <button type="button" onClick={toggle} aria-expanded={isOpen} className={rowClassName}>
          {content}
        </button>
      ) : (
        <Link
          ref={ref}
          to={localize(node.href)}
          activeOptions={ACTIVE_OPTIONS_EXACT}
          onClick={handleClick}
          aria-expanded={hasChildren ? isOpen : undefined}
          data-docs-nav-active={isActive ? "" : undefined}
          className={rowClassName}
        >
          {content}
        </Link>
      )}
      {/* The rail drops from where the parent's text starts. */}
      {isOpen && hasChildren && (
        <div className="mt-0.5 mb-1 ml-2.5 border-l border-border pl-1.5">
          <NavTree nodes={node.children} onNavigate={onNavigate} />
        </div>
      )}
    </div>
  );
}

function CategoryNode({
  node,
  onNavigate,
}: {
  node: Extract<DocsNavNode, { type: "category" }>;
  onNavigate?: () => void;
}) {
  const sectionLabel = useSectionLabel();
  return (
    <div className="not-first:mt-3.5">
      <div className="flex h-7 items-center pl-2.5 text-xs font-medium text-foreground max-lg:h-8">
        {sectionLabel(node)}
      </div>
      <NavTree nodes={node.children} onNavigate={onNavigate} />
    </div>
  );
}

function NavTree({ nodes, onNavigate }: NavTreeProps) {
  return (
    <div className="flex flex-col gap-0.5">
      {nodes.map((node) => {
        if (node.type === "category") {
          return (
            <CategoryNode key={`category-${node.label}`} node={node} onNavigate={onNavigate} />
          );
        }
        if (node.type === "group") {
          return <GroupNode key={`group-${node.segment}`} node={node} onNavigate={onNavigate} />;
        }
        return <PageLink key={`page-${node.href}`} node={node} onNavigate={onNavigate} />;
      })}
    </div>
  );
}

/** One product's pages in a list that scrolls by itself and keeps the current page in view. */
export function DocsNav({ nodes, className, onNavigate }: NavTreeProps & { className: string }) {
  const { t } = useTranslation();
  return (
    <>
      <nav
        aria-label={t("nav.docs")}
        data-docs-nav-scroller=""
        className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 ${className}`}
      >
        <NavTree nodes={nodes} onNavigate={onNavigate} />
      </nav>
      <ScriptOnce>{CENTER_BEFORE_PAINT}</ScriptOnce>
    </>
  );
}
