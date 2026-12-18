import { type RefObject, Suspense, lazy, useCallback, useSyncExternalStore } from "react";
import { sceneOrNothing } from "./internal/scene-download";
import "./hero-atmosphere.css";

// The artwork and its motion load only in browsers wide enough to show them.
const UnderstoryScene = lazy(() => sceneOrNothing(() => import("./internal/scene-view")));

/** Below this width the foliage would crowd the hero copy, so the scene is not drawn at all. */
const WIDE_QUERY = "(min-width: 1101px)";
/**
 * Forced colors redraw the foliage's faint ink at full contrast, so there the scene is not drawn
 * either. Asked this way round because a browser that does not know the feature matches neither
 * of its values, and must still show the scene.
 */
const FORCED_COLORS_QUERY = "(forced-colors: active)";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

interface HeroAtmosphereProps {
  /** The hero headline: the butterflies keep to either side of its text. */
  headlineRef: RefObject<HTMLElement | null>;
  /** The product mockup: the cursor over it never disturbs the scene. */
  mockupRef: RefObject<HTMLElement | null>;
}

/**
 * Decorative foliage and butterflies behind the landing hero. Render it as the first child of a
 * `relative` page container, followed by the page content in a positioned element: the content
 * then paints in front of it. It never takes pointer input. Nothing renders on the server, so
 * hydration never sees it.
 */
export function HeroAtmosphere({ headlineRef, mockupRef }: HeroAtmosphereProps) {
  const isWide = useMediaQuery(WIDE_QUERY);
  const forcesColors = useMediaQuery(FORCED_COLORS_QUERY);
  const prefersReducedMotion = useMediaQuery(REDUCED_MOTION_QUERY);
  if (!isWide || forcesColors) {
    return null;
  }
  return (
    <Suspense fallback={null}>
      <UnderstoryScene
        headlineRef={headlineRef}
        mockupRef={mockupRef}
        animate={!prefersReducedMotion}
      />
    </Suspense>
  );
}

/** Whether the media query matches; false on the server and while hydrating. */
function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  );
}
