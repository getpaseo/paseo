import { Await } from "@tanstack/react-router";
import { Suspense, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  createMockupPlayer,
  DESIGN_HEIGHT,
  DESIGN_WIDTH,
  MockupWindow,
  ScaledMockup,
  usePlayOnScreen,
} from "~/components/mockup";
import { QuietLink } from "~/components/quiet-link";
import { PICTURE_GAP_CLASS, Section, SectionHead, Split, Stage } from "~/components/section";
import { useLocale, useLocalizePath } from "~/i18n";
import {
  formatInstalls,
  getAuthor,
  type Plugin,
  pluginListing,
  type PluginShowcase,
} from "~/plugins";
import { PLUGINS_LINKED } from "~/plugins/launch";
import { pluginHref } from "~/plugins/links";
import { PluginTile } from "~/plugins/plugin-tile";

const REPOSITORY_URL = "https://github.com/getpaseo/paseo";
const DIRECTORY = PLUGINS_LINKED
  ? { href: "/plugins", external: false }
  : { href: "https://paseo.cafe", external: true };

export function PluginsSection({ plugins }: { plugins: Promise<PluginShowcase | null> }) {
  const { t } = useTranslation();
  const community = useMemo(
    () => (
      <SectionHead
        as="h3"
        title={t("landing.plugins.communityTitle")}
        description={t("landing.plugins.communityDescription")}
      >
        <CommunityLinks plugins={plugins} />
      </SectionHead>
    ),
    [plugins, t],
  );
  return (
    <Section labelledBy="plugins-heading">
      <SectionHead
        id="plugins-heading"
        title={t("landing.plugins.title")}
        description={t("landing.plugins.description")}
      />
      <div className={PICTURE_GAP_CLASS}>
        <PluginScene />
      </div>
      <div className="mt-14 md:mt-16 lg:mt-22">
        <Split text={community}>
          <Suspense fallback={TILE_PLACEHOLDERS}>
            <Await promise={plugins}>
              {(showcase) => (showcase ? <FeaturedPlugins featured={showcase.featured} /> : null)}
            </Await>
          </Suspense>
        </Split>
      </div>
    </Section>
  );
}

/**
 * The app while an agent adds a panel to it: the window's top right corner, where the panel lands.
 * The window grows with the block, so the crop keeps the whole chat beside the panel. On a phone
 * that would be too small to read, so the window stays larger there and the crop favors the panel.
 */
function PluginScene() {
  const { t } = useTranslation();
  const [player] = useState(() => createMockupPlayer("extend", { opensOnMessage: true }));
  const startLine = useRef<HTMLDivElement>(null);
  usePlayOnScreen(player, startLine);
  return (
    <Stage className="h-[340px] sm:aspect-[1046/540] sm:h-auto">
      <div
        ref={startLine}
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-1/2 h-px"
      />
      <div className="absolute top-5 right-5 left-0 flex justify-end sm:top-8 sm:right-8 lg:top-11 lg:right-11">
        <div className="w-[760px] shrink-0 sm:w-[125.5%]">
          <ScaledMockup
            width={DESIGN_WIDTH}
            height={DESIGN_HEIGHT}
            borderRadius={18}
            label={t("landing.plugins.pictureLabel")}
            className="ring-1 ring-mockup-ring shadow-[0_24px_64px_-24px_var(--color-mockup-shadow)]"
          >
            <MockupWindow player={player} />
          </ScaledMockup>
        </div>
      </div>
    </Stage>
  );
}

function CommunityLinks({ plugins }: { plugins: Promise<PluginShowcase | null> }) {
  const { t } = useTranslation();
  const locale = useLocale();
  const localize = useLocalizePath();
  const browse = t("landing.plugins.browse");
  return (
    <ul className="flex flex-col items-start gap-2.5">
      <li>
        <QuietLink href={localize(DIRECTORY.href)} external={DIRECTORY.external}>
          <Suspense fallback={browse}>
            <Await promise={plugins}>
              {(showcase) =>
                showcase
                  ? t("landing.plugins.browseAll", {
                      total: showcase.count.toLocaleString(locale),
                    })
                  : browse
              }
            </Await>
          </Suspense>
        </QuietLink>
      </li>
      <li>
        <QuietLink href={localize("/docs/plugins")}>{t("landing.plugins.docs")}</QuietLink>
      </li>
      <li>
        <QuietLink href={REPOSITORY_URL} external>
          {t("landing.plugins.fork")}
        </QuietLink>
      </li>
    </ul>
  );
}

const TILE_GRID_CLASS = "grid gap-3 sm:grid-cols-2";
const TILE_CLASS = "rounded-[14px] bg-card p-4.5";

// Holds the tiles' place while the registry answers.
const TILE_PLACEHOLDERS = (
  <div aria-hidden="true" className={TILE_GRID_CLASS}>
    {["first", "second", "third", "fourth"].map((place) => (
      <div key={place} className={`h-[150px] ${TILE_CLASS}`} />
    ))}
  </div>
);

function FeaturedPlugins({ featured }: { featured: PluginShowcase["featured"] }) {
  return (
    <ul className={TILE_GRID_CLASS}>
      {featured.map(({ plugin, installs }) => (
        <li key={plugin.id} className="min-w-0">
          <FeaturedPlugin plugin={plugin} installs={installs} />
        </li>
      ))}
    </ul>
  );
}

function FeaturedPlugin({ plugin, installs }: { plugin: Plugin; installs: number | null }) {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const listing = pluginListing(plugin, useLocale());
  return (
    <a
      href={localize(pluginHref(plugin.id))}
      className={`flex h-full items-start gap-3.5 transition-colors hover:bg-surface-active focus-visible:outline-2 focus-visible:outline-ring ${TILE_CLASS}`}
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
