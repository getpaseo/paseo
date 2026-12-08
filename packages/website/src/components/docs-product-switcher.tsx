import { Braces, ChevronsUpDown, Layers, Puzzle } from "lucide-react";
import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Menu, MenuLink } from "~/components/menu";
import { PaseoHubMark } from "~/components/paseo-brand";
import { type DocsProductId, getDocsProducts } from "~/docs";
import { useLocale, useLocalizePath } from "~/i18n";

// Core has a neutral icon so the Paseo logo appears once on the page.
const PRODUCT_ICONS: Record<DocsProductId, ComponentType<{ className?: string }>> = {
  core: Layers,
  hub: PaseoHubMark,
  plugins: Puzzle,
  sdk: Braces,
};

function ProductTile({ id, large }: { id: DocsProductId; large?: boolean }) {
  const Icon = PRODUCT_ICONS[id];
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center bg-secondary text-foreground ${large ? "size-7 rounded-[7px]" : "size-5 rounded-[5px]"}`}
    >
      <Icon className={large ? "size-4" : "size-3.5"} />
    </span>
  );
}

/** Names the product whose docs are on screen, and opens another one at its first page. */
export function DocsProductSwitcher({ current }: { current: DocsProductId }) {
  const { t } = useTranslation();
  const locale = useLocale();
  const localize = useLocalizePath();
  const currentName = t(`docs.products.${current}.name`);
  const products = getDocsProducts(locale);

  const menu = (
    <Menu
      className="relative flex w-full"
      buttonLabel={t("docs.productSwitcher", { product: currentName })}
      // The 9px start padding plus the border puts the icon on the sidebar's text rail.
      buttonClassName="flex h-[34px] w-full items-center gap-2 rounded-lg border border-border bg-card pr-2.5 pl-[9px] text-[13.5px] font-medium text-foreground transition-colors hover:bg-muted aria-expanded:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text max-lg:h-10 pointer-coarse:h-10"
      button={
        <>
          <ProductTile id={current} />
          <span className="min-w-0 flex-1 truncate text-left">{currentName}</span>
          <ChevronsUpDown
            aria-hidden="true"
            className="size-3.5 shrink-0 text-extra-muted-foreground"
          />
        </>
      }
      menuLabel={t("docs.productMenu")}
      // Wider than the sidebar's button, so the longest description fits beside the check. It
      // scrolls on a screen too short for it, such as a phone held sideways.
      menuClassName="left-0 max-h-[calc(100dvh-8rem)] w-64 min-w-full overflow-y-auto overscroll-contain"
    >
      {products.map(({ id, href }) => (
        <MenuLink key={id} href={localize(href)} checked={id === current}>
          <ProductTile id={id} large />
          <span className="flex flex-col">
            <span className="text-[13.5px] leading-[18px] font-medium text-foreground">
              {t(`docs.products.${id}.name`)}
            </span>
            <span className="text-xs leading-4 text-extra-muted-foreground">
              {t(`docs.products.${id}.description`)}
            </span>
          </span>
        </MenuLink>
      ))}
    </Menu>
  );

  return (
    <>
      {menu}
      {/* The menu needs scripts; without them the other products are plain links. */}
      <noscript>
        <ul
          aria-label={t("docs.productMenu")}
          className="flex flex-wrap gap-x-3 pl-2.5 text-[13px] text-muted-foreground"
        >
          {products
            .filter(({ id }) => id !== current)
            .map(({ id, href }) => (
              <li key={id}>
                <a href={localize(href)} className="hover:text-foreground">
                  {t(`docs.products.${id}.name`)}
                </a>
              </li>
            ))}
        </ul>
      </noscript>
    </>
  );
}
