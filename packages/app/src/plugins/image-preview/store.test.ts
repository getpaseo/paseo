import { describe, expect, it, vi } from "vitest";
import { createPluginImagePreviewStore } from "./store";

const IMAGES = [
  { uri: "data:image/png;base64,AAAA", name: "first.png" },
  { uri: "data:image/png;base64,BBBB" },
  { uri: "data:image/png;base64,CCCC", name: "third.png" },
];

describe("plugin image preview store", () => {
  it("clamps indexes, validates & defensively copies images, pages, replaces, and closes once", () => {
    const store = createPluginImagePreviewStore();
    expect(() => store.open({ images: [] })).toThrow("at least one image");
    expect(() => store.open({ images: [{ uri: "" }] })).toThrow("at least one image");
    expect(store.getSnapshot()).toBeNull();

    store.open({
      images: [{ uri: "data:image/png;base64,AAAA", name: 3 }, { name: "no-uri" }] as never,
    });
    expect(store.getSnapshot()).toEqual({
      images: [{ uri: "data:image/png;base64,AAAA" }],
      index: 0,
    });

    const copy = [...IMAGES];
    store.open({ images: copy, index: 9 });
    copy.length = 0;
    expect(store.getSnapshot()?.index).toBe(2);
    store.open({ images: IMAGES, index: -3 });
    expect(store.getSnapshot()?.index).toBe(0);

    const listener = vi.fn();
    store.subscribe(listener);
    store.open({ images: IMAGES, index: 1 });
    store.select(2);
    store.select(3);
    store.select(-1);
    expect(store.getSnapshot()).toEqual({ images: IMAGES, index: 0 });
    expect(listener).toHaveBeenCalledTimes(3);

    store.open({ images: IMAGES.slice(0, 1) });
    store.close();
    store.close();
    store.select(1);
    expect(store.getSnapshot()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(5);
  });
});
