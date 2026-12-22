import { useCallback, useEffect, useState } from "react";
import type { LayoutChangeEvent } from "react-native";
import { readMeasuredWidth } from "@/hooks/use-container-width";
import { LRUCache } from "@/utils/lru-cache";

const CAPACITY = 64;

interface Remembered<Content> {
  box?: number;
  content?: Content;
}

export type WidthMemory<Content> = LRUCache<string, Remembered<Content>>;

export function createWidthMemory<Content>(): WidthMemory<Content> {
  return new LRUCache(CAPACITY);
}

/**
 * Widths a component measures, remembered by what it draws (`key`), so that mounting the same
 * thing again draws it on the first frame; layout corrects a width that has since changed.
 *
 * `box` belongs to the mounted node and survives a change of key, because a node whose size stays
 * the same reports no new layout. `content` belongs to the key. A key that changes in place starts
 * unmeasured even when it is remembered: the box may still have the size the previous key gave it,
 * and only layout tells. Callers must therefore measure the content again for every key.
 */
export function useRememberedWidths<Content>(memory: WidthMemory<Content>, key: string) {
  const [box, setBox] = useState(() => memory.peek(key)?.box);
  const [measured, setMeasured] = useState(() => ({ key, content: memory.peek(key)?.content }));
  const content = measured.key === key ? measured.content : undefined;
  const onBoxLayout = useCallback((event: LayoutChangeEvent) => {
    const width = readMeasuredWidth(event);
    if (width !== null) setBox(width);
  }, []);
  const setContent = useCallback(
    (change: (previous: Content | undefined) => Content) => {
      setMeasured((previous) => {
        const base = previous.key === key ? previous.content : undefined;
        const next = change(base);
        return previous.key === key && next === base ? previous : { key, content: next };
      });
    },
    [key],
  );
  // Writing on commit makes a drawn entry the newest. Rendering only peeks, so a render React
  // throws away does not change what gets evicted.
  useEffect(() => {
    memory.set(key, { box, content });
  }, [memory, key, box, content]);
  return { box, content, onBoxLayout, setContent };
}
