import { useLucideContext } from "lucide-react-native/context";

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
