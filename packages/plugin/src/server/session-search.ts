import { basename } from "node:path";

export function normalizeImportSessionQuery(query?: string): string | undefined {
  return query?.trim().toLowerCase() || undefined;
}

export function matchesSessionQuery(
  session: { title?: string | null; cwd: string },
  normalizedQuery?: string,
): boolean {
  if (!normalizedQuery || session.title?.toLowerCase().includes(normalizedQuery)) return true;
  return basename(session.cwd.replaceAll("\\", "/")).toLowerCase().includes(normalizedQuery);
}
