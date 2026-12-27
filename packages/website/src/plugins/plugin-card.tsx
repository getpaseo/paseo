import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useLocale, useLocalizePath } from "~/i18n";
import { AuthorAvatar } from "./author-link";
import { InstallCount } from "./install-count";
import { pluginCardScreenshot } from "./thumbnails";
import { pluginHref } from "./links";
import { PluginTile } from "./plugin-tile";
import {
  categoryLabel,
  FALLBACK_CATEGORIES,
  findCategory,
  firstMediaImage,
  getAuthor,
  type Plugin,
  type PluginCategory,
  pluginListing,
} from "./registry";

export const PLUGIN_GRID_CLASS =
  "grid gap-x-4 gap-y-8 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4";

/** First allowed image, or the plugin tile on a quiet backdrop when there is none. */
function PluginShot({ plugin }: { plugin: Plugin }) {
  const url = firstMediaImage(plugin, useLocale());
  return (
    <div
      aria-hidden
      className="aspect-[16/10] overflow-hidden rounded-xl border border-hairline bg-surface-subtle transition-colors group-hover:border-hairline-strong"
    >
      {url ? (
        <img
          {...pluginCardScreenshot(plugin.id, url)}
          alt=""
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover object-left-top"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-[radial-gradient(circle_at_30%_20%,var(--color-surface-active),transparent_60%)]">
          <PluginTile plugin={plugin} size="lg" />
        </div>
      )}
    </div>
  );
}

/**
 * Gallery card, in three rows under the screenshot: tile and name, description, then author and
 * `children`, such as when the plugin was added or its install count.
 */
export function PluginCard({ plugin, children }: { plugin: Plugin; children?: ReactNode }) {
  const author = getAuthor(plugin);
  const listing = pluginListing(plugin, useLocale());
  const localize = useLocalizePath();
  return (
    // Grid items size to their content by default; min-w-0 keeps the card in its column.
    <a href={localize(pluginHref(plugin.id))} className="group block min-w-0">
      <PluginShot plugin={plugin} />
      <div className="mt-3 flex items-center gap-2">
        <PluginTile plugin={plugin} size="xs" />
        <p className="min-w-0 truncate text-sm font-medium text-foreground">{listing.name}</p>
      </div>
      <p className="mt-2 line-clamp-2 min-h-10 break-words text-xs leading-5 text-muted-foreground">
        {listing.description}
      </p>
      <p className="mt-2 flex min-w-0 items-center gap-1.5 text-xs text-extra-muted-foreground">
        <AuthorAvatar author={author} size="xs" />
        <span className="truncate">{author.name}</span>
        {children !== undefined && (
          <>
            <span aria-hidden>·</span>
            <span className="flex-shrink-0">{children}</span>
          </>
        )}
      </p>
    </a>
  );
}

/** Ranked row for the directory's Most installed list. */
export function PluginRankRow({
  plugin,
  categories = FALLBACK_CATEGORIES,
  rank,
  installs,
}: {
  plugin: Plugin;
  categories?: readonly PluginCategory[];
  rank: number;
  installs: number;
}) {
  const { t } = useTranslation();
  const listing = pluginListing(plugin, useLocale());
  const localize = useLocalizePath();
  const category = plugin.categories[0] ? findCategory(plugin.categories[0], categories) : null;
  return (
    <a
      href={localize(pluginHref(plugin.id))}
      className="flex items-center gap-3 rounded-lg px-4 py-2.5 transition-colors hover:bg-surface-hover"
    >
      <span className="text-sm tabular-nums text-extra-muted-foreground">{rank}</span>
      <PluginTile plugin={plugin} size="sm" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm text-foreground">{listing.name}</p>
        <p className="truncate text-xs text-extra-muted-foreground">
          {category && categoryLabel(category, t)}
        </p>
      </div>
      <span className="text-xs text-muted-foreground">
        <InstallCount count={installs} />
      </span>
    </a>
  );
}
