import { vi } from "vitest";

interface ForwardRefComponentLike {
  render: (...args: unknown[]) => unknown;
}

/**
 * Counts JS render-body executions of a `forwardRef` component (including discarded render-phase
 * retries that `<React.Profiler>` collapses into a single commit).
 */
export function spyForwardRefRenders(component: unknown) {
  const candidate = component as Partial<ForwardRefComponentLike> | null;
  if (!candidate || typeof candidate.render !== "function") {
    throw new Error("Expected a forwardRef component with a render function");
  }
  return vi.spyOn(candidate as ForwardRefComponentLike, "render");
}
