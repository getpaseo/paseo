import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * For work that can answer after a mounted component has moved on to something else. The returned
 * function stays bound to the `key` of the render that produced it, and holds only while the
 * component has that key on screen.
 */
export function useCommittedKeyGuard(key: string): () => boolean {
  const committedKeyRef = useRef<string | null>(key);
  useLayoutEffect(() => {
    committedKeyRef.current = key;
    return () => {
      committedKeyRef.current = null;
    };
  }, [key]);
  return useCallback(() => committedKeyRef.current === key, [key]);
}
