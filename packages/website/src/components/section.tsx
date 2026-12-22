import type { LucideIcon } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";

// The homepage's layout: sections apart by space alone, headings on one left rail, and every
// product picture on the same stage. Pages that still use rules and rails are in `page-frame.tsx`.

/** The space above a section. */
const GAP_CLASS = {
  /** Between two subjects. */
  section: "mt-24 md:mt-32 lg:mt-42",
  /** Above a strip that belongs with the subject before it. */
  strip: "mt-16 md:mt-24 lg:mt-30",
} as const;

export type SectionGap = keyof typeof GAP_CLASS;

/** The space between two parts of one section. */
export const PART_GAP_CLASS = "mt-14 md:mt-16 lg:mt-22";

export function Section({
  gap = "section",
  labelledBy,
  className = "",
  children,
}: {
  gap?: SectionGap;
  /** The id of the section's heading. */
  labelledBy?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={labelledBy} className={`${GAP_CLASS[gap]} ${className}`}>
      {children}
    </section>
  );
}

const HEADING_CLASS = {
  h2: "text-[26px] leading-[1.18] sm:text-[32px] sm:leading-[1.16]",
  h3: "text-[22px] leading-[1.25] sm:text-2xl sm:leading-[1.2]",
} as const;

/** A heading and its sentence, which always travel together. */
export function SectionHead({
  as: Heading = "h2",
  id,
  title,
  description,
  align = "left",
  children,
}: {
  as?: keyof typeof HEADING_CLASS;
  id?: string;
  title: ReactNode;
  description?: ReactNode;
  align?: "left" | "center";
  children?: ReactNode;
}) {
  return (
    <div className={`max-w-[38rem] ${align === "center" ? "mx-auto text-center" : ""}`}>
      <Heading
        id={id}
        className={`font-display font-semibold tracking-[-0.022em] text-balance text-foreground ${HEADING_CLASS[Heading]}`}
      >
        {title}
      </Heading>
      {description ? (
        <p className="mt-3.5 text-base leading-[1.55] text-balance text-muted-foreground sm:text-[17px]">
          {description}
        </p>
      ) : null}
      {children ? <div className="mt-5">{children}</div> : null}
    </div>
  );
}

/** Words on the left rail, and what they are about beside them. */
export function Split({
  text,
  align = "center",
  children,
}: {
  text: ReactNode;
  align?: "center" | "start";
  children: ReactNode;
}) {
  return (
    <div
      className={`grid grid-cols-[minmax(0,1fr)] gap-10 lg:grid-cols-[minmax(0,392px)_minmax(0,1fr)] lg:gap-x-14 xl:gap-x-20 ${
        align === "center" ? "lg:items-center" : "lg:items-start"
      }`}
    >
      {text}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** The block every product picture sits on. Its edge is the only thing that clips the picture. */
export function Stage({
  className = "",
  style,
  children,
}: {
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <div
      style={style}
      className={`relative overflow-hidden rounded-[20px] bg-linear-to-b from-stage-top to-stage-bottom after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-stage-ring after:content-[''] after:ring-inset ${className}`}
    >
      {children}
    </div>
  );
}

/** The space between a heading and what is under it: a picture, a row of cards or buttons. */
export const PICTURE_GAP_CLASS = "mt-9 lg:mt-11";

/** Short points in columns, each an icon, a name and a sentence. */
export function PointGrid({ children }: { children: ReactNode }) {
  return (
    <div className="grid gap-x-12 gap-y-9 sm:grid-cols-2 lg:grid-cols-3 lg:gap-y-11">
      {children}
    </div>
  );
}

export function Point({
  icon: Icon,
  title,
  description,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
}) {
  return (
    <div>
      <Icon aria-hidden="true" className="size-5 text-muted-foreground" strokeWidth={1.5} />
      <h3 className="mt-3.5 text-base font-medium text-foreground">{title}</h3>
      <p className="mt-1.5 max-w-[22rem] text-[15px] leading-[1.55] text-pretty text-muted-foreground lg:max-w-[19rem]">
        {description}
      </p>
    </div>
  );
}
