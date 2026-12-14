import { Link, useLocation } from "@tanstack/react-router";
import { Menu as MenuIcon, X } from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { DocsNav } from "~/components/docs-nav";
import { DocsProductSwitcher } from "~/components/docs-product-switcher";
import { LanguageSelector } from "~/components/language-selector";
import { PaseoLockup } from "~/components/paseo-brand";
import { ThemeToggle } from "~/components/theme-toggle";
import { getDocsProduct } from "~/docs";
import { splitLocalePath, useLocale, useLocalizePath } from "~/i18n";

/** The viewport the sidebar appears at, replacing the header and its drawer. */
const SIDEBAR_QUERY = "(min-width: 64rem)";

function useCurrentProduct() {
  const { path } = splitLocalePath(useLocation().pathname);
  return getDocsProduct(path.slice("/docs/".length), useLocale());
}

function HomeLink() {
  const localize = useLocalizePath();
  return (
    <Link
      to={localize("/")}
      aria-label="Paseo"
      className="inline-flex items-center rounded-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent-text"
    >
      <PaseoLockup className="h-[22px] w-auto" />
    </Link>
  );
}

/** The wide layout's column: the pinned header over the current product's pages. */
export function DocsSidebar() {
  const product = useCurrentProduct();
  return (
    <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col border-r border-border lg:flex">
      <div className="flex shrink-0 flex-col gap-4 px-4 pt-5 pb-2.5">
        <div className="flex h-7 items-center justify-between gap-3 pl-2.5">
          <HomeLink />
          {/* Page-wide controls collect at this end of the row. */}
          {/* The toggle is a ghost control, so its glyph, not its hover box, ends the row. */}
          <div className="-mr-2 flex items-center gap-1">
            <LanguageSelector appearance="pill" />
            <ThemeToggle />
          </div>
        </div>
        <DocsProductSwitcher current={product.id} />
      </div>
      <DocsNav
        key={product.id}
        nodes={product.tree}
        className="pt-2 pb-8 [mask-image:linear-gradient(to_bottom,transparent,black_10px,black_calc(100%-24px),transparent)]"
      />
    </aside>
  );
}

/** The narrow layout's header, and the drawer that holds what the sidebar holds. */
export function DocsMobileHeader({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const product = useCurrentProduct();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const toggle = useCallback(() => onOpenChange(!open), [open, onOpenChange]);
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);

  useEffect(() => {
    if (!open) return;
    function closeOnEscape(event: KeyboardEvent) {
      // A menu inside the drawer takes Escape first.
      if (event.key !== "Escape" || event.defaultPrevented) return;
      close();
      buttonRef.current?.focus();
    }
    const wide = window.matchMedia(SIDEBAR_QUERY);
    function closeWhenWide() {
      if (wide.matches) close();
    }
    document.addEventListener("keydown", closeOnEscape);
    wide.addEventListener("change", closeWhenWide);
    return () => {
      document.removeEventListener("keydown", closeOnEscape);
      wide.removeEventListener("change", closeWhenWide);
    };
  }, [open, close]);

  const Icon = open ? X : MenuIcon;

  return (
    <header className="sticky top-0 z-50 border-b border-border bg-background lg:hidden">
      <div className="flex h-14 items-center justify-between gap-3 pr-2 pl-4">
        <HomeLink />
        <div className="flex items-center gap-1.5">
          <LanguageSelector appearance="pill" />
          <ThemeToggle />
          <button
            ref={buttonRef}
            type="button"
            onClick={toggle}
            aria-label={open ? t("docs.closeMenu") : t("docs.openMenu")}
            aria-expanded={open}
            className="inline-flex size-10 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-text"
          >
            <Icon size={20} />
          </button>
        </div>
      </div>
      {open && (
        <div
          data-docs-drawer=""
          className="fixed inset-x-0 top-[calc(3.5rem+1px)] bottom-0 flex flex-col bg-background"
        >
          <div className="shrink-0 border-b border-border px-4 py-3">
            <DocsProductSwitcher current={product.id} />
          </div>
          <DocsNav key={product.id} nodes={product.tree} className="py-3" onNavigate={close} />
        </div>
      )}
    </header>
  );
}
