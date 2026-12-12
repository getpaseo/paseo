import { useEffect, useState, type ComponentType, type ReactElement } from "react";

/**
 * A panel implementation that loads on first render, native flavor. Metro bundles `import()`
 * inline on native, so there is nothing to defer. The loader stays out of `<Suspense>` because
 * Unistyles' ref cleanup `suspend()`s, and never unlinks, a node that unmounts under a suspended
 * boundary. The registry then keeps a dangling `ShadowNodeFamily` that crashes the next theme
 * change. The web flavor is `lazy-panel.web.tsx`.
 */
export function createLazyPanel<P extends object>(
  load: () => Promise<ComponentType<P>>,
  fallback: ReactElement,
): ComponentType<P> {
  let Loaded: ComponentType<P> | null = null;

  return function LazyPanel(props: P) {
    const [, setLoaded] = useState(false);
    const [failure, setFailure] = useState<{ error: unknown } | null>(null);

    useEffect(() => {
      // Another instance may have finished loading after this one rendered its fallback.
      if (Loaded) {
        setLoaded(true);
        return undefined;
      }
      let cancelled = false;
      load().then(
        (component) => {
          Loaded = component;
          if (!cancelled) setLoaded(true);
          return component;
        },
        (error: unknown) => {
          if (!cancelled) setFailure({ error });
        },
      );
      return () => {
        cancelled = true;
      };
    }, []);

    // The workspace error boundary offers Retry; remounting this component starts a new `load()`.
    if (failure) throw failure.error;
    return Loaded ? <Loaded {...(props as P & object)} /> : fallback;
  };
}
