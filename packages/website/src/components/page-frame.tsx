import type * as React from "react";
import { SiteHeader } from "~/components/site-header";

/** Shared outer container width. Uses a transparent md:border-x when unframed to avoid a 1px shift. */
export const PAGE_CONTAINER_CLASS =
  "mx-auto w-full max-w-[1160px] md:border-x md:border-transparent";

/** Shared outer rail width and vertical hairlines across marketing pages. */
export const PAGE_RAIL_CLASS = "mx-auto w-full max-w-[1160px] md:border-x md:border-hairline";

/** Shared inner horizontal padding so every page element shares one left/right rail. */
export const PAGE_INSET_CLASS = "px-5 sm:px-8 md:px-14";

/** Extend scrollable content from the mobile inset to the viewport edges. */
export const MOBILE_PAGE_BLEED_CLASS = "-mx-5 px-5";

/** Full-width header band locking logo and navigation to the same (x, y) across pages. */
export function PageHeaderBand({ framed = false }: { framed?: boolean }) {
  return (
    <div className={framed ? "border-b border-hairline" : ""}>
      <div
        className={`${framed ? PAGE_RAIL_CLASS : PAGE_CONTAINER_CLASS} ${PAGE_INSET_CLASS} py-4 md:py-5`}
      >
        <SiteHeader />
      </div>
    </div>
  );
}

const BAND_PADDING = {
  section: "py-14 md:py-20",
  compact: "py-12 md:py-16",
  hero: "pt-12 pb-14 md:pt-16 md:pb-20",
} as const;

/**
 * A full-width architectural band separated by a 1px horizontal hairline with quiet crosshair
 * ticks where the horizontal rule meets the vertical frame rails.
 */
export function ChapterBand({
  children,
  spacing,
  ruled = true,
  framed = true,
  tint = "none",
}: {
  children: React.ReactNode;
  spacing: keyof typeof BAND_PADDING;
  ruled?: boolean;
  framed?: boolean;
  tint?: "none" | "subtle";
}) {
  return (
    <div
      className={`overflow-x-clip ${ruled ? "border-t border-hairline" : ""} ${
        tint === "subtle" ? "bg-surface-subtle" : ""
      }`}
    >
      <div
        className={`relative ${framed ? PAGE_RAIL_CLASS : PAGE_CONTAINER_CLASS} ${PAGE_INSET_CLASS} ${BAND_PADDING[spacing]}`}
      >
        {ruled && framed ? <RailIntersectionTicks /> : null}
        {children}
      </div>
    </div>
  );
}

/** Quiet 9px hairlines centered on the left and right vertical rail intersections. */
function RailIntersectionTicks() {
  return (
    <>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -top-[4.5px] -left-[4.5px] hidden h-[9px] w-[9px] md:block"
      >
        <span className="absolute top-1/2 left-0 h-px w-full -translate-y-1/2 bg-tick" />
        <span className="absolute top-0 left-1/2 h-full w-px -translate-x-1/2 bg-tick" />
      </span>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -top-[4.5px] -right-[4.5px] hidden h-[9px] w-[9px] md:block"
      >
        <span className="absolute top-1/2 left-0 h-px w-full -translate-y-1/2 bg-tick" />
        <span className="absolute top-0 left-1/2 h-full w-px -translate-x-1/2 bg-tick" />
      </span>
    </>
  );
}

/** Section opener on `/hub`: an optional mono eyebrow, a commanding title and a short lede. */
export function SectionOpener({
  eyebrow,
  title,
  description,
  headingId,
  className = "mb-10 md:mb-12",
}: {
  eyebrow?: string;
  title: React.ReactNode;
  description?: React.ReactNode;
  headingId?: string;
  className?: string;
}) {
  return (
    <div className={`max-w-2xl space-y-3 ${className}`}>
      {eyebrow ? (
        <p className="font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-accent-text">
          {eyebrow}
        </p>
      ) : null}
      <h2
        id={headingId}
        className="font-display text-3xl font-semibold tracking-[-0.025em] leading-[1.1] text-foreground sm:text-4xl md:text-[42px]"
      >
        {title}
      </h2>
      {description ? (
        <p className="max-w-xl text-base leading-relaxed text-pretty text-muted-foreground">
          {description}
        </p>
      ) : null}
    </div>
  );
}

const GRID_COLUMNS = {
  "2": "grid-cols-1 lg:grid-cols-2",
  "3": "grid-cols-1 md:grid-cols-3",
} as const;

/**
 * Hairline-divided shared-border cell grid. Uses 1px background gap so interior hairlines never
 * double up across responsive column counts.
 */
export function HairlineGrid({
  children,
  columns = "3",
  className = "",
  clipContents = true,
}: {
  children: React.ReactNode;
  columns?: keyof typeof GRID_COLUMNS;
  className?: string;
  clipContents?: boolean;
}) {
  return (
    <div
      className={`grid gap-px rounded-xl border border-hairline bg-hairline ${clipContents ? "overflow-hidden" : ""} ${GRID_COLUMNS[columns]} ${className}`}
    >
      {children}
    </div>
  );
}
