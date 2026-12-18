import type { AttachmentEntry, AttachmentKind } from "./types";

interface KindCount {
  kind: AttachmentKind;
  count: number;
}

function isSameKind(a: AttachmentKind, b: AttachmentKind): boolean {
  if (a.type === "image") return b.type === "image";
  if (a.type === "file") return b.type === "file" && a.fileType === b.fileType;
  return b.type === "other" && a.name === b.name;
}

/** Groups the attachments by kind, in the order each kind first appears. */
function countKinds(entries: readonly AttachmentEntry[]): KindCount[] {
  const counts: KindCount[] = [];
  for (const { kind } of entries) {
    const existing = counts.find((candidate) => isSameKind(candidate.kind, kind));
    if (existing) {
      existing.count += 1;
    } else {
      counts.push({ kind, count: 1 });
    }
  }
  return counts;
}

/**
 * "1 image, 4 CSV, Typed by Sam": images and file types read with their count, and an attachment
 * of any other kind reads by name. `formatImages` supplies the localized image count.
 */
export function describeKinds(
  entries: readonly AttachmentEntry[],
  formatImages: (count: number) => string,
): string {
  return countKinds(entries)
    .map(({ kind, count }) => {
      if (kind.type === "image") return formatImages(count);
      if (kind.type === "file") return `${count} ${kind.fileType}`;
      return kind.name;
    })
    .join(", ");
}
