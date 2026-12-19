import type { ImagePreviewItem, ImagePreviewOptions } from "@getpaseo/plugin/client/react-native";

export interface PluginImagePreviewState {
  images: readonly ImagePreviewItem[];
  index: number;
}

const clampIndex = (index: number | undefined, count: number): number =>
  typeof index === "number" && Number.isFinite(index)
    ? Math.min(count - 1, Math.max(0, Math.trunc(index)))
    : 0;

const isPreviewItem = (value: unknown): value is ImagePreviewItem =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { uri?: unknown }).uri === "string" &&
  (value as { uri: string }).uri.length > 0;

export function createPluginImagePreviewStore() {
  let state: PluginImagePreviewState | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: PluginImagePreviewState | null) => {
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => state,
    open(options: ImagePreviewOptions): void {
      const images = Array.isArray(options?.images) ? options.images.filter(isPreviewItem) : [];
      if (images.length === 0) throw new Error("Image preview needs at least one image with a uri");
      publish({
        images: images.map((img) => ({
          uri: img.uri,
          ...(typeof img.name === "string" ? { name: img.name } : {}),
        })),
        index: clampIndex(options.index, images.length),
      });
    },
    select(index: number): void {
      if (!state) return;
      const next = clampIndex(index, state.images.length);
      if (next !== state.index) publish({ ...state, index: next });
    },
    close(): void {
      if (state) publish(null);
    },
  };
}

export const pluginImagePreviewStore = createPluginImagePreviewStore();
export const openImagePreview = (options: ImagePreviewOptions): void =>
  pluginImagePreviewStore.open(options);
