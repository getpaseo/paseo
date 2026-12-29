function extractBaseName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("data:")) return null;
  let pathPart = trimmed;
  const queryIndex = pathPart.indexOf("?");
  if (queryIndex !== -1) pathPart = pathPart.slice(0, queryIndex);
  const hashIndex = pathPart.indexOf("#");
  if (hashIndex !== -1) pathPart = pathPart.slice(0, hashIndex);
  const schemeMatch = /^[a-z][a-z0-9+.-]*:\/\//i.exec(pathPart);
  if (schemeMatch) {
    const rest = pathPart.slice(schemeMatch[0].length);
    const slashIndex = rest.indexOf("/");
    if (slashIndex === -1) return null;
    pathPart = rest.slice(slashIndex);
  }
  const segments = pathPart.split(/[\\/]/);
  const last = segments[segments.length - 1]?.trim();
  if (!last || last === "." || last === "..") return null;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** Derives a suggested filename from the original path/name when present, or the URI basename. */
export function suggestImageFileName(uri: string, originalName?: string | null): string | null {
  if (originalName) {
    const fromOriginal = extractBaseName(originalName);
    if (fromOriginal) return fromOriginal;
  }
  return extractBaseName(uri);
}
