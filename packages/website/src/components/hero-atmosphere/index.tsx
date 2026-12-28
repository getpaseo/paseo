import { useInView } from "framer-motion";
import { type RefObject, Suspense, lazy, useCallback, useRef, useSyncExternalStore } from "react";
import { sceneOrNothing } from "./internal/scene-download";
import "./hero-atmosphere.css";

// The artwork and its motion load only in browsers wide enough to show them.
const UnderstoryScene = lazy(() => sceneOrNothing(() => import("./internal/scene-view")));
const StillFoliage = lazy(() =>
  sceneOrNothing(() =>
    import("./internal/foliage-view").then((view) => ({ default: view.Foliage })),
  ),
);

/** Below this width the foliage would crowd the hero copy, so the scene is not drawn at all. */
const WIDE_QUERY = "(min-width: 1101px)";
/**
 * Forced colors redraw the foliage's faint ink at full contrast, so there the scene is not drawn
 * either. Asked this way round because a browser that does not know the feature matches neither
 * of its values, and must still show the scene.
 */
const FORCED_COLORS_QUERY = "(forced-colors: active)";
/**
 * The room a clearing takes above its statement, under the same two conditions. It is in the
 * styles so the server's page has it already, and nothing moves when the foliage arrives.
 */
const CLEARING_ROOM_CLASS = "hidden h-34 min-[1101px]:block forced-colors:hidden";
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
  const hasRoom = useSceneRoom();
  const prefersReducedMotion = useMediaQuery(REDUCED_MOTION_QUERY);
  if (!hasRoom) {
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

const NEAR_VIEW = { once: true, margin: "600px" } as const;

/**
 * The hero's foliage again, still, behind a short centered statement further down the page. Render
 * it as the first child of a `relative isolate` element: it pushes the statement down to make room
 * for itself where it shows. It is drawn once the visitor is near it.
 */
export function FoliageClearing({
  mirrored = false,
  crop = "top",
}: {
  mirrored?: boolean;
  /** Which part of the scene shows: its top, or the denser growth lower down. */
  crop?: "top" | "low";
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const isNear = useInView(hostRef, NEAR_VIEW);
  const hasRoom = useSceneRoom();
  return (
    <>
      <div
        ref={hostRef}
        aria-hidden="true"
        className={`understory-clearing ${mirrored ? "understory-clearing-mirrored" : ""}`}
      >
        {isNear && hasRoom ? (
          <Suspense fallback={null}>
            <div className={`understory understory-still understory-still-${crop}`}>
              <StillFoliage />
            </div>
          </Suspense>
        ) : null}
      </div>
      <div aria-hidden="true" className={CLEARING_ROOM_CLASS} />
    </>
  );
}

/** Whether this browser shows the foliage at all. */
function useSceneRoom(): boolean {
  const isWide = useMediaQuery(WIDE_QUERY);
  const forcesColors = useMediaQuery(FORCED_COLORS_QUERY);
  return isWide && !forcesColors;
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
