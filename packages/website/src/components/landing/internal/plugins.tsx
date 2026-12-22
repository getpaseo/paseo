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
import {
  PART_GAP_CLASS,
  PICTURE_GAP_CLASS,
  Section,
  SectionHead,
  Split,
  Stage,
} from "~/components/section";
import { useLocale, useLocalizePath } from "~/i18n";
import type { PluginShowcase } from "~/plugins";
import { FeaturedPlugins } from "~/plugins/featured-plugins";
import { PLUGINS_LINKED } from "~/plugins/launch";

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
      <div className={PART_GAP_CLASS}>
        <Split text={community}>
          <FeaturedPlugins showcase={plugins} />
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
