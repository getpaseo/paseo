// Small shared bits for the mobile mockups. Tile fills are the app's identity
// palette — packages/app/src/styles/identity-colors.ts — surfaced as
// `--color-mock-tile-*` tokens in styles.css.

import * as React from "react";
import { PaseoMark as CanonicalPaseoMark } from "../../paseo-brand";

export function PaseoMark({ size = 20, className }: { size?: number; className?: string }) {
  return <CanonicalPaseoMark width={size} height={size} className={className} />;
}

/** A hashed identity tile — one letter on a muted identity fill. */
export function LetterTile({
  letter,
  tone,
}: {
  letter: string;
  tone: "red" | "violet" | "amber" | "teal";
}) {
  return (
    <span
      className={`flex size-[20px] shrink-0 items-center justify-center rounded-[5px] text-[10px] font-semibold text-white ${TILE_TONE[tone]}`}
    >
      {letter}
    </span>
  );
}

const TILE_TONE = {
  red: "bg-mock-tile-red",
  violet: "bg-mock-tile-violet",
  amber: "bg-mock-tile-amber",
  teal: "bg-mock-tile-teal",
} as const;

/** The Paseo project tile — white butterfly on the black app plate. */
export function PaseoTile() {
  return (
    <span className="flex size-[20px] shrink-0 items-center justify-center bg-black text-white">
      <PaseoMark size={16} />
    </span>
  );
}

const GLASS =
  "shrink-0 rounded-full border border-mock-border-accent bg-mock-glass text-mock-fg shadow-[0_2px_10px_rgba(0,0,0,0.06)]";

/** A round glass button. */
export function GlassButton({ children }: { children: React.ReactNode }) {
  return <span className={`grid size-[48px] place-items-center ${GLASS}`}>{children}</span>;
}

/** Glass buttons that share one capsule, each on a 40px pitch. */
export function GlassCapsule({ children }: { children: React.ReactNode }) {
  return (
    <span className={`flex h-[48px] items-center px-[3px] ${GLASS}`}>
      {React.Children.map(children, (child) => (
        <span className="grid w-[40px] place-items-center">{child}</span>
      ))}
    </span>
  );
}

function Glyph({ children }: { children: React.ReactNode }) {
  return (
    <svg
      width="26"
      height="24"
      viewBox="0 0 26 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export function MenuGlyph() {
  return (
    <Glyph>
      <path d="M2.5 6.5h21M2.5 12h21M2.5 17.5h21" />
    </Glyph>
  );
}

export function FilterGlyph() {
  return (
    <Glyph>
      <path d="M2.5 6h21M6 12h14M9 18h8" />
    </Glyph>
  );
}

export function HostsGlyph() {
  return (
    <Glyph>
      <rect x="1" y="2.5" width="24" height="19" rx="3" />
      <path d="M1 8.8h24M1 15.2h24M20 5.7h.01M20 12h.01M20 18.3h.01" />
    </Glyph>
  );
}

export function ExplorerGlyph() {
  return (
    <Glyph>
      <rect x="1" y="2.5" width="24" height="19" rx="3" />
      <path d="M16.5 2.5v19" />
      <path d="M19.5 7h2.5M19.5 10.2h2.5M19.5 13.4h2.5" strokeWidth="1.3" />
    </Glyph>
  );
}

export function MoreGlyph() {
  return (
    <Glyph>
      <path d="M5 12h.01M13 12h.01M21 12h.01" strokeWidth="4.4" />
    </Glyph>
  );
}

export function TabCountGlyph({ count }: { count: number }) {
  return (
    <span className="grid size-[20px] place-items-center rounded-[3px] border-[1.8px] border-current text-[10px] leading-none font-bold tabular-nums">
      {count}
    </span>
  );
}
