import { useActionHandler } from "@/actions";
import { hasUndoableWorkspaceArchive, undoLatestWorkspaceArchive } from "./undo-window";

/**
 * Cmd/Ctrl+Z for the archive toast. Mounted once at the app root because the row that started
 * the archive unmounts as soon as its workspace hides. It claims the key only while an archive
 * can be undone, so the key falls through to text undo the rest of the time.
 */
export function WorkspaceArchiveUndoShortcutHost(): null {
  useActionHandler(
    "paseo/workspace.archive.undo",
    () => (undoLatestWorkspaceArchive() ? undefined : { handled: false }),
    { enabled: hasUndoableWorkspaceArchive },
  );
  return null;
}
