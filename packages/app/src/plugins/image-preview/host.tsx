import { useMemo, useSyncExternalStore } from "react";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import { pluginImagePreviewStore } from "./store";

export function PluginImagePreviewHost() {
  const state = useSyncExternalStore(
    pluginImagePreviewStore.subscribe,
    pluginImagePreviewStore.getSnapshot,
    pluginImagePreviewStore.getSnapshot,
  );
  const current = state?.images[state.index];
  const source = useMemo<ImageLightboxSource | null>(
    () => (current ? { type: "uri", uri: current.uri } : null),
    [current],
  );
  const paging = useMemo(
    () =>
      state
        ? {
            index: state.index,
            count: state.images.length,
            onSelect: pluginImagePreviewStore.select,
          }
        : undefined,
    [state],
  );
  return (
    <AttachmentLightbox
      source={source}
      onClose={pluginImagePreviewStore.close}
      title={current?.name}
      paging={paging}
    />
  );
}
