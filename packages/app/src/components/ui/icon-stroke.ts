import { useLucideContext } from "lucide-react-native/context";

/** Lucide draws in a 24-unit box scaled to the glyph's size. */
const ICON_VIEWBOX = 24;
/** Lucide's own stroke, where no provider sets one. */
const LUCIDE_DEFAULT_STROKE_WIDTH = 2;

/**
 * The stroke the glyphs around a component draw at, in Lucide's 24-unit space: what the app's
 * `LucideProvider` sets for the layout. An icon the app draws itself takes it, so its line keeps
 * the weight of the Lucide glyphs beside it.
 */
export function useIconStrokeWidth(): number {
  return useLucideContext().strokeWidth ?? LUCIDE_DEFAULT_STROKE_WIDTH;
}

/** The on-screen width of a `strokeWidth` line in a glyph `glyphSize` points wide, for a border. */
export function iconLineWidth(glyphSize: number, strokeWidth: number): number {
  return (strokeWidth * glyphSize) / ICON_VIEWBOX;
}
