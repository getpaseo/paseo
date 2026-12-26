import type { ExplorerTreeRow } from "./tree";

/** Tree entries and filter matches share these fields. */
export type ExplorerEntryRef = Pick<ExplorerTreeRow["entry"], "kind" | "name" | "path">;

export type ExplorerListRow =
  | { type: "entry"; row: ExplorerTreeRow }
  | { type: "draft"; parentPath: string; kind: "file" | "directory"; depth: number }
  | { type: "rename"; entry: ExplorerEntryRef; depth: number };

export type ExplorerPendingEdit =
  | { type: "create"; parentPath: string; kind: "file" | "directory" }
  | { type: "rename"; entry: ExplorerEntryRef };

function listRowPath(row: ExplorerListRow): string | null {
  if (row.type === "entry") return row.row.entry.path;
  return row.type === "rename" ? row.entry.path : null;
}

export function findRevealIndex(rows: readonly ExplorerListRow[], path: string | null) {
  return path === null ? -1 : rows.findIndex((row) => listRowPath(row) === path);
}

export function buildListRows(
  treeRows: ExplorerTreeRow[],
  pendingEdit: ExplorerPendingEdit | null,
): ExplorerListRow[] {
  const rows: ExplorerListRow[] = treeRows.map((row) =>
    pendingEdit?.type === "rename" && pendingEdit.entry.path === row.entry.path
      ? { type: "rename", entry: row.entry, depth: row.depth }
      : { type: "entry", row },
  );
  if (pendingEdit?.type !== "create") {
    return rows;
  }
  let insertionIndex = 0;
  let depth = 0;
  if (pendingEdit.parentPath !== ".") {
    const parentIndex = treeRows.findIndex((row) => row.entry.path === pendingEdit.parentPath);
    if (parentIndex >= 0) {
      insertionIndex = parentIndex + 1;
      depth = treeRows[parentIndex].depth + 1;
    }
  }
  rows.splice(insertionIndex, 0, {
    type: "draft",
    parentPath: pendingEdit.parentPath,
    kind: pendingEdit.kind,
    depth,
  });
  return rows;
}
