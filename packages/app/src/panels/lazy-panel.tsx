import { useEffect, useState, type ComponentType, type ReactElement } from "react";

/**
 * A panel implementation that loads on first render without `<Suspense>`.
 *
 * Keeping lazy panels out of `<Suspense>` avoids two runtime bugs:
 * - On web/Electron, `React.lazy` retries on React 19 `RetryLane` (which never expires and is
 *   throttled by `FALLBACK_THROTTLE_MS`), so continuous `SyncLane` store updates while an agent is
 *   streaming can starve the panel on its loading fallback indefinitely.
 * - On native, Unistyles' ref cleanup `suspend()`s, and never unlinks, a node that unmounts under a
 *   suspended boundary, leaving a dangling `ShadowNodeFamily` that crashes the next theme change.
 *
 * Web code-splitting is driven by the dynamic `import()` inside `load`, not by `React.lazy`, so
 * startup bundle splitting stays intact while chunk resolution commits on `DefaultLane`.
 */
export function createLazyPanel<P extends object>(
  load: () => Promise<ComponentType<P>>,
  fallback: ReactElement,
): ComponentType<P> {
  let Loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;

  function loadOnce(): Promise<ComponentType<P>> {
    if (!pending) {
      let attempt: Promise<ComponentType<P>>;
      try {
        attempt = load();
      } catch (error) {
        return Promise.reject(error);
      }
      pending = attempt.then(
        (component) => {
          Loaded = component;
          pending = null;
          return component;
        },
        (error: unknown) => {
          pending = null;
          throw error;
        },
      );
    }
    return pending;
  }

  return function LazyPanel(props: P) {
    const [loaded, setLoaded] = useState(() => Loaded !== null);
    const [failure, setFailure] = useState<{ error: unknown } | null>(null);

    useEffect(() => {
      if (loaded) {
        return undefined;
      }
      // Another instance may have finished loading after this one rendered its fallback.
      if (Loaded) {
        setLoaded(true);
        return undefined;
      }
      let cancelled = false;
      loadOnce().then(
        (component) => {
          if (!cancelled) {
            setLoaded(true);
          }
          return component;
        },
        (error: unknown) => {
          if (!cancelled) {
            setFailure({ error });
          }
        },
      );
      return () => {
        cancelled = true;
      };
    }, [loaded]);

    // The surrounding error boundary offers Retry; remounting this component starts a new `load()`.
    if (failure) {
      throw failure.error;
    }
    return Loaded ? <Loaded {...(props as P & object)} /> : fallback;
  };
}
