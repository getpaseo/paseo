import { Await } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import * as React from "react";
import { Trans, useTranslation } from "react-i18next";
import { CONTRIBUTORS_URL, type Contributor, type Contributors } from "~/contributors";

/**
 * Slots in the wall at each width, the last one a "+N" tile when more people contributed.
 * Phones show 4 rows of 7, wider screens 3 rows of 21; the column templates below must match.
 */
const COMPACT_SLOTS = 28;
const WIDE_SLOTS = 63;

const WALL_CLASS =
  "mt-6 grid grid-cols-[repeat(7,minmax(0,36px))] justify-between gap-x-1 gap-y-2.5 md:grid-cols-[repeat(21,minmax(0,40px))]";
const TILE_CLASS =
  "flex aspect-square w-full items-center justify-center rounded-full shadow-[0_0_0_1px_var(--color-hairline-strong)]";
const LINK_FOCUS_CLASS =
  "rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text";

/** How many faces fit in `slots`, leaving the last slot for "+N" when some do not. */
function facesThatFit(total: number, slots: number): number {
  return total > slots ? slots - 1 : total;
}

const COUNT_COMPONENTS = { count: <span className="text-foreground" /> };

function ContributorAvatar({
  contributor,
  compactHidden,
}: {
  contributor: Contributor;
  compactHidden: boolean;
}) {
  return (
    <li className={compactHidden ? "hidden md:block" : undefined}>
      <a
        href={contributor.htmlUrl}
        target="_blank"
        rel="noopener noreferrer"
        title={`@${contributor.login}`}
        className={`block transition-transform hover:-translate-y-px ${LINK_FOCUS_CLASS}`}
      >
        <img
          src={contributor.avatarUrl}
          alt={contributor.login}
          width={40}
          height={40}
          loading="lazy"
          decoding="async"
          className={`${TILE_CLASS} bg-muted object-cover`}
        />
      </a>
    </li>
  );
}

function MoreTile({ count, className }: { count: number; className: string }) {
  const { t } = useTranslation();
  return (
    <li className={className}>
      <a
        href={CONTRIBUTORS_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={t("sponsor.contributors.more", { count })}
        className={`${TILE_CLASS} bg-surface-subtle font-mono text-[10.5px] tracking-[-0.02em] text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground ${LINK_FOCUS_CLASS}`}
      >
        +{count}
      </a>
    </li>
  );
}

function ContributorWall({ contributors }: { contributors: Contributors }) {
  const { t } = useTranslation();
  const { total, shown } = contributors;
  const compactFaces = facesThatFit(total, COMPACT_SLOTS);
  const wideFaces = facesThatFit(total, WIDE_SLOTS);
  return (
    <ul aria-label={t("sponsor.contributors.list")} className={WALL_CLASS}>
      {shown.slice(0, wideFaces).map((contributor, index) => (
        <ContributorAvatar
          key={contributor.login}
          contributor={contributor}
          compactHidden={index >= compactFaces}
        />
      ))}
      {total > compactFaces ? (
        <MoreTile count={total - compactFaces} className="md:hidden" />
      ) : null}
      {total > wideFaces ? (
        <MoreTile count={total - wideFaces} className="hidden md:block" />
      ) : null}
    </ul>
  );
}

function ContributorsBandContent({ contributors }: { contributors: Contributors }) {
  const { t } = useTranslation();
  return (
    <div className="mt-10 border-t border-hairline pt-8 md:mt-14 md:pt-10">
      <div className="flex items-baseline justify-between gap-6">
        <p className="font-mono text-[11px] font-medium uppercase leading-none tracking-[0.14em] text-extra-muted-foreground">
          <Trans
            i18nKey="sponsor.contributors.count"
            count={contributors.total}
            components={COUNT_COMPONENTS}
          />
        </p>
        <a
          href={CONTRIBUTORS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-sm text-[13px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent-text"
        >
          {t("sponsor.contributors.all")}
          <ArrowRight aria-hidden="true" className="size-[13px] text-extra-muted-foreground" />
        </a>
      </div>
      <p className="mt-3.5 max-w-2xl text-sm leading-relaxed text-pretty text-prose">
        {t("sponsor.contributors.thanks")}
      </p>
      <ContributorWall contributors={contributors} />
    </div>
  );
}

/**
 * The people who have landed changes in Paseo, below the ways to back it. The list streams in
 * after the page, so a slow GitHub never delays a navigation, and it renders nothing when GitHub
 * could not be reached.
 */
export function ContributorsBand({ contributors }: { contributors: Promise<Contributors | null> }) {
  // `Await` adds a boundary only for a truthy fallback; without this one the whole page would wait.
  return (
    <React.Suspense fallback={null}>
      <Await promise={contributors}>
        {(loaded) =>
          loaded && loaded.total > 0 ? <ContributorsBandContent contributors={loaded} /> : null
        }
      </Await>
    </React.Suspense>
  );
}
