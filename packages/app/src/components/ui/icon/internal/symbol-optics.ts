import type { SFSymbol, SymbolViewProps } from "expo-symbols";

/**
 * Apple's toolbars draw their glyphs at 17pt, medium weight, large scale: `sidebar.leading`
 * measures 25.3×19.7pt with a 1.8pt stroke in Files, which is that configuration exactly.
 */
export const SYMBOL_WEIGHT = "medium" satisfies SymbolViewProps["weight"];
export const SYMBOL_SCALE = "large" satisfies SymbolViewProps["scale"];

/** The icon size at which a symbol draws at Apple's toolbar size: the glyph of a touch pill. */
export const APPLE_TOOLBAR_GLYPH_BOX = 24;

/**
 * The longer side of each symbol's image in that configuration, from `UIImage.size` on iOS 27.2.
 *
 * `SymbolView` takes no point size: it scales the image to fit its frame. In one shared frame a
 * plus would grow and a sidebar would shrink, each with its own stroke. A frame as large as the
 * symbol's natural size keeps them all at one point size, and so at one stroke.
 */
export const SYMBOL_EXTENTS = {
  "line.3.horizontal": 27.33,
  "sidebar.leading": 30.67,
  "sidebar.trailing": 30.67,
  ellipsis: 24,
  "chevron.backward": 22.67,
  xmark: 22.67,
  magnifyingglass: 25.67,
  gearshape: 27.33,
  "line.3.horizontal.decrease": 27.33,
  "server.rack": 30.67,
  plus: 23.33,
  "folder.badge.plus": 33,
  "calendar.badge.clock": 30.33,
  archivebox: 27,
  "puzzlepiece.extension": 31,
  "questionmark.circle": 26,
  "gauge.with.needle": 26,
  "chevron.up": 24,
  desktopcomputer: 31.0,
  "chevron.right": 22.67,
  "plus.circle": 26.0,
  "minus.circle": 26.0,
  safari: 26.0,
  "square.and.arrow.down": 29.0,
  terminal: 30.67,
  "doc.on.doc": 31.33,
  "arrow.uturn.backward": 26.0,
  "circle.lefthalf.filled": 26.0,
  "bubble.left.and.bubble.right": 36.0,
  keyboard: 32.67,
  bell: 26.33,
  "info.circle": 26.0,
  shippingbox: 27.67,
  "person.crop.circle": 26.0,
  "wrench.and.screwdriver": 31.0,
  folder: 30.0,
  "rectangle.stack": 29.67,
  waveform: 26.67,
  "chart.bar": 33.0,
  iphone: 27.0,
  network: 26.0,
  square: 25.33,
} as const satisfies Partial<Record<SFSymbol, number>>;

/** A symbol we can draw. Measure a new one here before the registry can name it. */
export type IconSymbol = keyof typeof SYMBOL_EXTENTS;

/** The symbol's frame, and the margin that makes it lay out as a centred `iconSize` square. */
export function symbolFrame(symbol: IconSymbol, iconSize: number) {
  const size = (SYMBOL_EXTENTS[symbol] * iconSize) / APPLE_TOOLBAR_GLYPH_BOX;
  return { size, margin: (iconSize - size) / 2 };
}
