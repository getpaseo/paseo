export interface SavePluginImageInput {
  /** Raw encoded raster image bytes (e.g. PNG, JPEG, WebP). Never base64 text. */
  data: Uint8Array;
  /** Raster MIME type (e.g. `"image/png"`, `"image/jpeg"`, `"image/webp"`). */
  mimeType: string;
}

export interface SavedPluginImage {
  /** Absolute path to the saved content-addressed attachment on this host. */
  path: string;
  /** Normalized canonical raster MIME type. */
  mimeType: string;
}

export interface PluginAttachments {
  /**
   * Persists raw raster image bytes in Paseo's private content-addressed attachment store and
   * returns the host path and normalized MIME type suitable for `ToolCallImage`.
   */
  saveImage(input: SavePluginImageInput): Promise<SavedPluginImage>;
}
