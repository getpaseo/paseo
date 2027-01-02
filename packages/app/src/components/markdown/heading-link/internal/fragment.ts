/**
 * Extracts and normalizes the fragment of a same-document `#heading` Markdown
 * link, or returns `null` when the destination is not a non-empty fragment.
 */
export function parseHeadingFragment(url: string): string | null {
  if (!url.startsWith("#")) return null;
  const raw = url.slice(1);
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Keep raw text when an author wrote a literal `%` without percent-encoding.
  }
  const normalized = decoded.trim().normalize("NFC").toLowerCase();
  return normalized.length > 0 ? normalized : null;
}
