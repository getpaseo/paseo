import { Await } from "@tanstack/react-router";
import { Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useLocale, useLocalizePath } from "~/i18n";
import { pluginHref } from "./links";
import { PluginTile } from "./plugin-tile";
import type { PluginShowcase } from "./published";
import { formatInstalls, getAuthor, type Plugin, pluginListing, SHOWCASE_SIZE } from "./registry";

const GRID_CLASS = "grid gap-3 sm:grid-cols-2";
const CARD_CLASS = "rounded-[14px] bg-card p-4.5";

// Holds the cards' place while the registry answers.
const PLACEHOLDERS = (
  <div aria-hidden="true" className={GRID_CLASS}>
    {Array.from({ length: SHOWCASE_SIZE }, (_, place) => (
      <div key={place} className={`h-[150px] ${CARD_CLASS}`} />
    ))}
  </div>
);

/** The showcase's featured plugins as compact cards. Renders nothing when there is no showcase. */
export function FeaturedPlugins({ showcase }: { showcase: Promise<PluginShowcase | null> }) {
  return (
    <Suspense fallback={PLACEHOLDERS}>
      <Await promise={showcase}>
        {(loaded) =>
          loaded ? (
            <ul className={GRID_CLASS}>
              {loaded.featured.map(({ plugin, installs }) => (
                <li key={plugin.id} className="min-w-0">
                  <FeaturedPluginCard plugin={plugin} installs={installs} />
                </li>
              ))}
            </ul>
          ) : null
        }
      </Await>
    </Suspense>
  );
}

function FeaturedPluginCard({ plugin, installs }: { plugin: Plugin; installs: number | null }) {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const listing = pluginListing(plugin, useLocale());
  return (
    <a
      href={localize(pluginHref(plugin.id))}
      className={`flex h-full items-start gap-3.5 transition-colors hover:bg-surface-active focus-visible:outline-2 focus-visible:outline-ring ${CARD_CLASS}`}
    >
      <PluginTile plugin={plugin} size="sm" />
      <div className="min-w-0">
        <h4 className="truncate text-[15px] font-medium text-foreground">{listing.name}</h4>
        <p className="mt-1 line-clamp-3 min-h-[4.5em] text-[13.5px] leading-normal break-words text-muted-foreground">
          {listing.description}
        </p>
        <p className="mt-3 truncate text-xs text-extra-muted-foreground">
          {getAuthor(plugin).username}
          {installs ? ` · ${formatInstalls(installs)} ${t("plugins.installs")}` : null}
        </p>
      </div>
    </a>
  );
}
