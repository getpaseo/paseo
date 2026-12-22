// The GPUI adapters exchange files as `file://` URIs. The renderer percent-encodes
// the ones it emits (pasted files), so every adapter reads and writes them here.
import { escapeFileUriText } from "../../src/attachments/escape-file-uri-text";

/** The OS path named by a `file://` URI. Anything else is already a path and is returned as is. */
export function fileUriToPath(value) {
  const uri = String(value);
  if (!uri.startsWith("file://")) return uri;
  const encoded = uri.slice("file://".length).replace(/^localhost(?=\/)/, "");
  // Windows: `/C:/...` names the path `C:/...`.
  return decode(encoded).replace(/^\/(?=[A-Za-z]:)/, "");
}

export function pathToFileUri(path) {
  return `file://${escapeFileUriText(path)}`;
}

// A literal `%` in a hand-built URI is not an escape; keep the text rather than throw.
function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
