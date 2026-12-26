import React, { forwardRef, useCallback, useMemo } from "react";
import { Image as RNImage } from "react-native";

const CONTENT_FIT_TO_RESIZE_MODE = {
  contain: "contain",
  cover: "cover",
  fill: "stretch",
  none: "none",
  "scale-down": "center",
};

function normalizeSource(source) {
  if (source == null) return undefined;
  if (typeof source === "string") return { uri: source };
  if (typeof source === "number") return source;
  if (Array.isArray(source)) {
    const first = source.find((entry) => entry != null);
    return normalizeSource(first);
  }
  if (typeof source === "object") return source;
  return undefined;
}

function extractUri(source) {
  const normalized = normalizeSource(source);
  if (normalized && typeof normalized === "object" && typeof normalized.uri === "string") {
    return normalized.uri;
  }
  return null;
}

const ExpoImageAdapter = forwardRef(function ExpoImageAdapter(
  {
    source,
    contentFit,
    resizeMode,
    alt,
    accessibilityLabel,
    onLoad,
    onError,
    // Expo-image-only props stripped before forwarding to React Native Image.
    contentPosition: _contentPosition,
    placeholder: _placeholder,
    placeholderContentFit: _placeholderContentFit,
    transition: _transition,
    cachePolicy: _cachePolicy,
    priority: _priority,
    recyclingKey: _recyclingKey,
    allowDownscaling: _allowDownscaling,
    autoplay: _autoplay,
    enableLiveTextInteraction: _enableLiveTextInteraction,
    draggable: _draggable,
    blurhash: _blurhash,
    thumbhash: _thumbhash,
    responsivePolicy: _responsivePolicy,
    decodeFormat: _decodeFormat,
    sfEffect: _sfEffect,
    enforceEarlyResizing: _enforceEarlyResizing,
    displayPlaceholderAsFallback: _displayPlaceholderAsFallback,
    onDisplay: _onDisplay,
    ...rest
  },
  ref,
) {
  const resolvedSource = useMemo(() => normalizeSource(source), [source]);
  const resolvedResizeMode =
    resizeMode ?? (contentFit ? (CONTENT_FIT_TO_RESIZE_MODE[contentFit] ?? "cover") : "cover");

  const handleLoad = useCallback(
    (event) => {
      if (!onLoad) return;
      const nativeSource = event?.nativeEvent?.source;
      onLoad({
        cacheType: "none",
        source: {
          url: nativeSource?.uri ?? extractUri(source) ?? "",
          width: nativeSource?.width ?? 0,
          height: nativeSource?.height ?? 0,
          mediaType: null,
        },
      });
    },
    [onLoad, source],
  );

  const handleError = useCallback(
    (event) => {
      if (!onError) return;
      onError({
        error: event?.nativeEvent?.error ?? "Failed to load image",
      });
    },
    [onError],
  );

  return React.createElement(RNImage, {
    ...rest,
    ref,
    source: resolvedSource,
    resizeMode: resolvedResizeMode,
    accessibilityLabel: accessibilityLabel ?? alt,
    onLoad: onLoad ? handleLoad : undefined,
    onError: onError ? handleError : undefined,
  });
});

ExpoImageAdapter.loadAsync = function loadAsync(source) {
  const uri = extractUri(source);
  if (!uri) {
    return Promise.reject(new Error("Missing image URI"));
  }
  return new Promise((resolve, reject) => {
    RNImage.getSize(
      uri,
      (width, height) => {
        if (width > 0 && height > 0) {
          resolve({ width, height, scale: 1 });
        } else {
          reject(new Error("Image has no size"));
        }
      },
      (error) => {
        reject(error instanceof Error ? error : new Error(String(error ?? "Failed to load image")));
      },
    );
  });
};

export const Image = ExpoImageAdapter;
export default ExpoImageAdapter;
