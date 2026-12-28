import { useHydrated, useLocation } from "@tanstack/react-router";
import { Menu } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { DiscordIcon, GitHubIcon } from "~/components/brand-icons";
import { ghostControlClass, MenuRowContent, menuRowClass } from "~/components/controls";
import { SlideOverDrawer } from "~/components/drawer";
import { LanguageSelector } from "~/components/language-selector";
import { PaseoLockup } from "~/components/paseo-brand";
import { ThemeToggle } from "~/components/theme-toggle";
import { splitLocalePath, useLocalizePath } from "~/i18n";
import { PLUGINS_LINKED } from "~/plugins/launch";
import { useStars } from "~/routes/__root";
import "~/styles.css";

const NAV_ITEMS = [
  { path: "/hub", key: "nav.hub" as const },
  ...(PLUGINS_LINKED ? [{ path: "/plugins", key: "nav.plugins" as const }] : []),
  { path: "/blog", key: "nav.blog" as const },
  { path: "/docs", key: "nav.docs" as const },
  { path: "/changelog", key: "nav.changelog" as const },
  { path: "/download", key: "nav.download" as const },
  { path: "/sponsor", key: "nav.sponsor" as const },
] as const;

const DISCORD_URL = "https://discord.gg/jz8T2uahpH";
const GITHUB_URL = "https://github.com/getpaseo/paseo";

function isNavPathActive(currentPath: string, itemPath: string): boolean {
  return currentPath === itemPath || currentPath.startsWith(`${itemPath}/`);
}

export function SiteHeader() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const location = useLocation();
  const { stars } = useStars();
  const hydrated = useHydrated();
  const currentPath = splitLocalePath(location.pathname).path;

  const [menuOpen, setMenuOpen] = useState(false);
  const drawerId = useId();
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  const openMenu = useCallback(() => setMenuOpen(true), []);
  const closeMenu = useCallback(() => setMenuOpen(false), []);

  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!menuOpen || typeof window.matchMedia !== "function") return;
    const desktopQuery = window.matchMedia("(min-width: 1024px)");
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setMenuOpen(false);
    };
    desktopQuery.addEventListener("change", onChange);
    return () => desktopQuery.removeEventListener("change", onChange);
  }, [menuOpen]);

  const drawerHeader = useMemo(
    () => (
      <a
        href={localize("/")}
        onClick={closeMenu}
        aria-label="Paseo"
        className="inline-flex items-center rounded-md text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <PaseoLockup className="h-[20px] w-auto" />
      </a>
    ),
    [closeMenu, localize],
  );

  return (
    <header className="grid grid-cols-[1fr_auto] items-center gap-6 lg:grid-cols-[1fr_auto_1fr]">
      <a
        href={localize("/")}
        aria-label="Paseo"
        className="inline-flex shrink-0 items-center justify-self-start rounded-md text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <PaseoLockup className="h-[22px] w-auto" />
      </a>

      {/* Below xl the links close up, so the row still fits centered between the two sides. */}
      <nav aria-label={t("nav.primaryLabel")} className="hidden items-center lg:flex xl:gap-1">
        {NAV_ITEMS.map((item) => {
          const active = isNavPathActive(currentPath, item.path);
          return (
            <a
              key={item.path}
              href={localize(item.path)}
              aria-current={active ? "page" : undefined}
              className={`rounded-md px-2 py-1.5 text-sm whitespace-nowrap transition-colors xl:px-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                active
                  ? "bg-surface-hover font-medium text-foreground"
                  : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              }`}
            >
              {t(item.key)}
            </a>
          );
        })}
      </nav>

      {/* The last control's glyph, not its hover box, sits on the right rail. */}
      <div className="-mr-2 hidden items-center gap-0.5 justify-self-end lg:flex">
        <LanguageSelector />
        <ThemeToggle />
        <a
          href={DISCORD_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Discord"
          title="Discord"
          className={ghostControlClass()}
        >
          <DiscordIcon width="17" height="17" />
        </a>
        <a
          href={GITHUB_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={stars ? t("nav.githubStars", { stars }) : "GitHub"}
          title="GitHub"
          className={ghostControlClass({ shape: "label" })}
        >
          <GitHubIcon width="16" height="16" />
          {stars && <span className="tabular-nums">{stars}</span>}
        </a>
      </div>

      <button
        ref={menuButtonRef}
        type="button"
        onClick={openMenu}
        aria-label={menuOpen ? t("nav.closeMenu") : t("nav.openMenu")}
        aria-expanded={menuOpen}
        aria-controls={drawerId}
        disabled={!hydrated}
        className={`-mr-2 justify-self-end lg:hidden ${ghostControlClass()}`}
      >
        <Menu size={18} strokeWidth={1.75} aria-hidden="true" />
      </button>

      <SlideOverDrawer
        id={drawerId}
        open={menuOpen}
        onClose={closeMenu}
        side="right"
        label={t("nav.menu")}
        closeLabel={t("nav.closeMenu")}
        header={drawerHeader}
        returnFocusTo={menuButtonRef}
      >
        <nav aria-label={t("nav.primaryLabel")} className="flex flex-col gap-0.5">
          {NAV_ITEMS.map((item) => (
            <a
              key={item.path}
              href={localize(item.path)}
              onClick={closeMenu}
              aria-current={isNavPathActive(currentPath, item.path) ? "page" : undefined}
              className={menuRowClass({ active: isNavPathActive(currentPath, item.path) })}
            >
              {t(item.key)}
            </a>
          ))}
        </nav>

        <DrawerSection title={t("nav.preferences")}>
          <ThemeToggle variant="row" />
          <LanguageSelector appearance="row" />
        </DrawerSection>

        <DrawerSection title={t("nav.community")}>
          <a
            href={GITHUB_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={stars ? t("nav.githubStars", { stars }) : "GitHub"}
            className={menuRowClass()}
          >
            <MenuRowContent label="GitHub" value={stars} trailing="external">
              <GitHubIcon width="16" height="16" />
            </MenuRowContent>
          </a>
          <a
            href={DISCORD_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={menuRowClass()}
          >
            <MenuRowContent label="Discord" trailing="external">
              <DiscordIcon width="16" height="16" />
            </MenuRowContent>
          </a>
        </DrawerSection>
      </SlideOverDrawer>
    </header>
  );
}

/** A labelled group of drawer rows under a hairline, on the same left rail as the links above. */
function DrawerSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-5 border-t border-hairline pt-5">
      <h2 className="mb-2 font-mono text-[11px] uppercase tracking-[0.12em] text-extra-muted-foreground">
        {title}
      </h2>
      <div className="flex flex-col gap-0.5">{children}</div>
    </section>
  );
}
