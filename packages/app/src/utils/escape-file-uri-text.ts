/**
 * Escapes path text going into a `file://` URI. Readers treat `%` as an escape, and native file
 * APIs treat `#` and `?` as the start of a fragment or query.
 *
 * The GPUI file adapters import this too, and their tests run without the app's import aliases.
 */
export function escapeFileUriText(text: string): string {
  return text.replace(/[%#?]/g, (character) => encodeURIComponent(character));
}
