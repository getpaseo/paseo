import {
  isUncPathWithinRoot,
  parseLocalImagePath,
  parseUncPath,
  relativeUncPath,
} from "@getpaseo/protocol/path-utils";
import { localFileSourceToPath } from "@/attachments/utils";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";

export type AssistantImageSourceResolution =
  | { kind: "direct"; uri: string }
  | { kind: "file_rpc"; cwd: string; path: string };

/**
 * Normalize a local image path or `file:` URI while rejecting Win32 device namespace
 * paths (`\\.\...`, `\\?\...` outside local drives and `\\?\UNC\...`), malformed `file:`
 * URIs, and UNC network paths outside `workspaceRoot`.
 */
export function normalizeLocalImagePath(
  source: string,
  options?: { workspaceRoot?: string },
): string | null {
  const trimmed = source.trim();
  if (!trimmed) {
    return null;
  }

  let parsed = parseLocalImagePath(trimmed);
  if (parsed?.kind === "relative") {
    const converted = localFileSourceToPath(trimmed);
    if (converted !== trimmed) {
      parsed = parseLocalImagePath(converted);
    }
  }

  if (!parsed) {
    return null;
  }

  if (parsed.kind === "unc") {
    return isUncPathWithinRoot(parsed, options?.workspaceRoot) ? parsed.canonical : null;
  }

  return parsed.path;
}

export function resolveAssistantImageSource(input: {
  source: string;
  workspaceRoot?: string;
}): AssistantImageSourceResolution | null {
  const source = input.source.trim();
  if (!source) {
    return null;
  }

  if (/^(https?:|data:|blob:)/i.test(source)) {
    return { kind: "direct", uri: source };
  }

  const localPath = normalizeLocalImagePath(source, { workspaceRoot: input.workspaceRoot });
  if (!localPath) {
    return null;
  }

  const parsedUnc = parseUncPath(localPath);
  if (parsedUnc) {
    const workspaceRoot = input.workspaceRoot?.trim();
    if (!workspaceRoot) {
      return null;
    }
    const targetPath = /^[\\/]{2}\?[\\/]UNC[\\/]/i.test(workspaceRoot)
      ? (relativeUncPath(parsedUnc, workspaceRoot) ?? localPath)
      : localPath;
    return {
      kind: "file_rpc",
      cwd: workspaceRoot,
      path: targetPath,
    };
  }

  const readTarget = resolveFilePreviewReadTarget({
    path: localPath,
    workspaceRoot: input.workspaceRoot,
  });
  if (!readTarget) {
    return null;
  }

  return {
    kind: "file_rpc",
    cwd: readTarget.cwd,
    path: readTarget.path,
  };
}
