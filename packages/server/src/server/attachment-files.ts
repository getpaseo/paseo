import path from "node:path";
import { getRelativePathInsideRoot, normalizePathForIdentity } from "../utils/path.js";

/** Where the daemon saves conversation attachments under `$PASEO_HOME`, and how it names them. */
const ATTACHMENT_LAYOUTS = [
  {
    directory: "uploads",
    file: /^upload_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}[\\/][^\\/]+$/,
  },
  { directory: "paseo-attachments", file: /^[0-9a-f]{64}\.[a-z0-9]+$/ },
];

/**
 * Whether an absolute path names one saved attachment, after `..` and symlinks resolve. The
 * directories holding attachments never match, nor does anything else stored in them.
 */
export function isAttachmentFile(paseoHome: string, filePath: string): boolean {
  const target = normalizePathForIdentity(filePath);
  return ATTACHMENT_LAYOUTS.some(({ directory, file }) => {
    const root = normalizePathForIdentity(path.join(paseoHome, directory));
    const relative = getRelativePathInsideRoot(root, target);
    return relative !== null && file.test(relative);
  });
}
