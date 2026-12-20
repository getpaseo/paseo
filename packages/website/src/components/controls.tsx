import { ArrowUpRight, ChevronDown } from "lucide-react";
import type { ReactNode } from "react";

const FOCUS_RING_CLASS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * A borderless header control. At rest only its glyph or text shows, so the glyph is its visible
 * edge; the hover surface grows outward from it. Put `-mr-2` on the last control in a row so its
 * glyph, not its hover box, lands on the page rail.
 */
export function ghostControlClass({ shape = "icon" }: { shape?: "icon" | "label" } = {}): string {
  const size = shape === "icon" ? "w-8" : "gap-1.5 px-2 text-[13px] font-medium";
  return `group inline-flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground aria-expanded:bg-surface-hover aria-expanded:text-foreground disabled:cursor-default ${size} ${FOCUS_RING_CLASS}`;
}

/**
 * A full-width row in a drawer list. Its content sits on the drawer's left rail and the hover
 * surface bleeds `0.75rem` past the rail on both sides, so links, preferences, and community rows
 * all share one rail and one height.
 */
export function menuRowClass({ active = false }: { active?: boolean } = {}): string {
  const state = active
    ? "bg-surface-hover font-medium text-foreground"
    : "text-muted-foreground hover:bg-surface-hover hover:text-foreground aria-expanded:bg-surface-hover aria-expanded:text-foreground";
  return `group -mx-3 flex h-11 w-[calc(100%+1.5rem)] cursor-pointer items-center gap-3 rounded-lg px-3 text-left text-[15px] transition-colors ${state} ${FOCUS_RING_CLASS}`;
}

/**
 * The inside of a drawer row. The icon (children) sits on the rail, the label fills the row, and the
 * current value and a trailing affordance sit on the right. The trailing slot keeps a fixed width so
 * values line up even when a row has no affordance.
 */
export function MenuRowContent({
  children,
  label,
  value,
  trailing,
}: {
  children: ReactNode;
  label: string;
  value?: string | null;
  /** `external` for links that leave the site, `menu` for rows that open a menu. */
  trailing?: "external" | "menu";
}) {
  return (
    <>
      <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
        {children}
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {value ? (
        <span className="shrink-0 text-sm font-normal text-extra-muted-foreground tabular-nums">
          {value}
        </span>
      ) : null}
      <span
        aria-hidden="true"
        className="flex size-3.5 shrink-0 items-center justify-center text-extra-muted-foreground"
      >
        {trailing === "external" ? <ArrowUpRight size={14} strokeWidth={1.75} /> : null}
        {trailing === "menu" ? <MenuChevron /> : null}
      </span>
    </>
  );
}

/** The chevron on a control that opens a menu; it flips while the control's menu is open. */
export function MenuChevron() {
  return (
    <ChevronDown
      size={12}
      strokeWidth={1.75}
      aria-hidden="true"
      className="transition-transform duration-150 group-aria-expanded:rotate-180"
    />
  );
}
