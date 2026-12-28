import { lazy, Suspense, type ComponentType, type ReactElement } from "react";

/**
 * A panel implementation that loads on first render. React caches a rejected `lazy` forever, so a
 * failed download would survive the workspace error boundary's Retry. The loader failing swaps in a
 * fresh `lazy`, and the next render starts a new import.
 */
export function createLazyPanel<P extends object>(
  load: () => Promise<ComponentType<P>>,
  fallback: ReactElement,
): ComponentType<P> {
  let Loaded = createLoadable();

  function createLoadable() {
    return lazy(async () => {
      try {
        return { default: await load() };
      } catch (error) {
        Loaded = createLoadable();
        throw error;
      }
    });
  }

  return function LazyPanel(props: P) {
    return (
      <Suspense fallback={fallback}>
        <Loaded {...(props as P & object)} />
      </Suspense>
    );
  };
}
