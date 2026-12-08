import { useEffect, useState } from "react";

/**
 * Trails `value` by `delayMs`, so a value that drives a request settles before
 * it is sent. The current value stays the caller's — this only decides when the
 * expensive consumer gets to see it. A zero delay applies the value synchronously.
 */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    if (delayMs === 0) {
      setDebounced(value);
      return;
    }
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);

  return delayMs === 0 ? value : debounced;
}
