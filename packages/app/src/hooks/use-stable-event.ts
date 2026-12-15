import { useCallback, useRef } from "react";

export function useStableEvent<TArgs extends unknown[], TResult>(
  handler: (...args: TArgs) => TResult,
  scope?: unknown,
): (...args: TArgs) => TResult {
  // A captured callback can follow handler updates within its binding only.
  const ref = useRef({ scope, handler });
  if (!Object.is(ref.current.scope, scope)) ref.current = { scope, handler };
  const binding = ref.current;
  binding.handler = handler;
  return useCallback((...args: TArgs) => binding.handler(...args), [binding]);
}
