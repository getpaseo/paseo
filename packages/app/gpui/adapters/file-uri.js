// The GPUI adapters exchange files as `file://` URIs. The renderer percent-encodes
// the ones it emits (pasted files), so every adapter reads and writes them here.

/** The OS path named by a `file://` URI. Anything else is already a path and is returned as is. */
export function fileUriToPath(value) {
  const uri = String(value);
  if (!uri.startsWith("file://")) return uri;
  const encoded = uri.slice("file://".length).replace(/^localhost(?=\/)/, "");
  // Windows: `/C:/...` names the path `C:/...`.
  return decode(encoded).replace(/^\/(?=[A-Za-z]:)/, "");
}

/** Escapes only what a URI would read differently: an escape, a fragment or a query. */
export function pathToFileUri(path) {
  return `file://${path.replace(/[%#?]/g, (character) => encodeURIComponent(character))}`;
}

// A literal `%` in a hand-built URI is not an escape; keep the text rather than throw.
function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
