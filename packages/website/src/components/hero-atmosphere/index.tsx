import {
  type ComponentProps,
  type ComponentType,
  type RefObject,
  Suspense,
  lazy,
  useCallback,
  useSyncExternalStore,
} from "react";
import type SceneView from "./internal/scene-view";
import "./hero-atmosphere.css";

// The artwork and its motion load only in browsers wide enough to show them. If the download
// fails the hero goes without it: the decoration must never take the page down with it.
const UnderstoryScene = lazy<ComponentType<ComponentProps<typeof SceneView>>>(() =>
  import("./internal/scene-view").catch(() => ({ default: NoScene })),
);

function NoScene() {
  return null;
}

/** Below this width the foliage would crowd the hero copy, so the scene is not drawn at all. */
const WIDE_QUERY = "(min-width: 1101px)";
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
  const prefersReducedMotion = useMediaQuery(REDUCED_MOTION_QUERY);
  if (!isWide) {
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
