import type { ForgeWeb } from "@getpaseo/protocol/messages";
import { type Forge, forgeFromRemoteUrl, getForgePresentation } from "@/git/forge";
import {
  BUILTIN_CLIENT_FORGE_HOST,
  type ClientForgeHostSnapshot,
} from "@/git/client-forge-registry";
import type { DesktopOpenTarget, OpenDesktopTargetInput } from "@/workspace/desktop-open-targets";
import {
  type ResolvedWorkspaceFilePaths,
  resolveWorkspaceFilePaths,
  resolveWorktreeRepoRelativeFilePath,
  resolveWorktreeScope,
  type WorkspaceFileLocation,
} from "@/workspace/file-open";

interface CheckoutStatusForOpenTarget {
  isGit: boolean;
  repoRoot?: string | null;
  worktreeRelativeCwd?: string | null;
  remoteUrl?: string | null;
  forgeWeb?: ForgeWeb | null;
  currentBranch?: string | null;
}

export interface PlannedDesktopOpenTarget {
  source: "desktop";
  id: string;
  label: string;
  editorId: string;
  icon: DesktopOpenTarget["icon"];
  openInput: OpenDesktopTargetInput;
}

export interface PlannedForgeOpenTarget {
  source: "forge";
  forge: Forge;
  id: Forge;
  label: string;
  url: string;
}

export type PlannedWorkspaceOpenTarget = PlannedDesktopOpenTarget | PlannedForgeOpenTarget;

export interface PlanWorkspaceOpenTargetsInput {
  workspaceDirectory: string;
  directoryPath?: string | null;
  activeFile?: WorkspaceFileLocation | null;
  resolvedActiveFile?: ResolvedWorkspaceFilePaths | null;
  desktopTargets: readonly DesktopOpenTarget[];
  canUseDesktopBridge: boolean;
  isLocalExecution: boolean;
  checkoutStatus?: CheckoutStatusForOpenTarget | null;
  forge?: Forge | null;
  clientForgeHost?: ClientForgeHostSnapshot;
}

function resolveActiveFileForOpenTargets(
  input: Pick<
    PlanWorkspaceOpenTargetsInput,
    "activeFile" | "resolvedActiveFile" | "workspaceDirectory"
  >,
): ResolvedWorkspaceFilePaths | null {
  if (input.resolvedActiveFile !== undefined) {
    return input.resolvedActiveFile;
  }
  return input.activeFile
    ? resolveWorkspaceFilePaths({
        path: input.activeFile.path,
        workspaceRoot: input.workspaceDirectory,
      })
    : null;
}

function planDesktopOpenTargets(input: {
  workspaceDirectory: string;
  directoryPath?: string | null;
  activeFile?: WorkspaceFileLocation | null;
  resolvedFile: ResolvedWorkspaceFilePaths | null;
  desktopTargets: readonly DesktopOpenTarget[];
  canUseDesktopBridge: boolean;
  isLocalExecution: boolean;
}): PlannedDesktopOpenTarget[] {
  if (!input.canUseDesktopBridge || !input.isLocalExecution) {
    return [];
  }

  const resolvedDirectory =
    input.directoryPath === undefined || input.directoryPath === null
      ? null
      : resolveWorkspaceFilePaths({
          path: input.directoryPath,
          workspaceRoot: input.workspaceDirectory,
        });
  if (input.directoryPath !== undefined && input.directoryPath !== null) {
    if (!resolvedDirectory?.relativePath) {
      return [];
    }
  }
  const workspacePath = resolvedDirectory?.absolutePath ?? input.workspaceDirectory;

  return input.desktopTargets.map((target) => {
    if (!input.resolvedFile) {
      return {
        source: "desktop",
        id: target.id,
        label: target.label,
        editorId: target.id,
        icon: target.icon,
        openInput: { editorId: target.id, workspacePath },
      };
    }
    return {
      source: "desktop",
      id: target.id,
      label: target.label,
      editorId: target.id,
      icon: target.icon,
      openInput: {
        editorId: target.id,
        workspacePath,
        filePath: input.resolvedFile.absolutePath,
        ...(input.activeFile?.lineStart ? { line: input.activeFile.lineStart } : {}),
      },
    };
  });
}

function buildForgeWebUrl(
  forge: Forge,
  clientForgeHost: ClientForgeHostSnapshot,
  input: {
    remoteUrl: string | null | undefined;
    forgeWeb: ForgeWeb | null | undefined;
    branch: string | null | undefined;
    path: string | null;
    lineStart?: number;
    lineEnd?: number;
  },
): string | null {
  const presentation = getForgePresentation(forge, clientForgeHost);
  if (input.path) {
    return (
      presentation.buildBlobUrl?.({
        remoteUrl: input.remoteUrl,
        forgeWeb: input.forgeWeb,
        branch: input.branch,
        path: input.path,
        lineStart: input.lineStart,
        lineEnd: input.lineEnd,
      }) ?? null
    );
  }
  return (
    presentation.buildBranchTreeUrl?.({
      remoteUrl: input.remoteUrl,
      forgeWeb: input.forgeWeb,
      branch: input.branch,
    }) ?? null
  );
}

function planForgeOpenTarget(input: {
  workspaceDirectory: string;
  activeFile?: WorkspaceFileLocation | null;
  resolvedFile: ResolvedWorkspaceFilePaths | null;
  checkoutStatus?: CheckoutStatusForOpenTarget | null;
  forge?: Forge | null;
  clientForgeHost: ClientForgeHostSnapshot;
}): PlannedForgeOpenTarget | null {
  if (!input.checkoutStatus?.isGit) {
    return null;
  }
  const forge =
    input.forge ??
    forgeFromRemoteUrl(input.checkoutStatus.remoteUrl, input.clientForgeHost) ??
    null;
  if (!forge) {
    return null;
  }
  const scope = resolveWorktreeScope({
    cwd: input.workspaceDirectory,
    checkoutStatus: input.checkoutStatus,
  });
  const blobPath = input.activeFile
    ? resolveWorktreeRepoRelativeFilePath({
        path: input.activeFile.path,
        ...scope,
        resolvedFile: input.resolvedFile,
      })
    : null;
  const url = buildForgeWebUrl(forge, input.clientForgeHost, {
    remoteUrl: input.checkoutStatus.remoteUrl,
    forgeWeb: input.checkoutStatus.forgeWeb,
    branch: input.checkoutStatus.currentBranch,
    path: blobPath,
    lineStart: input.activeFile?.lineStart,
    lineEnd: input.activeFile?.lineEnd,
  });
  if (!url) {
    return null;
  }
  return {
    source: "forge",
    forge,
    id: forge,
    label: getForgePresentation(forge, input.clientForgeHost).brandLabel,
    url,
  };
}

export function planWorkspaceOpenTargets(
  input: PlanWorkspaceOpenTargetsInput,
): PlannedWorkspaceOpenTarget[] {
  const resolvedFile = resolveActiveFileForOpenTargets(input);
  const desktopTargets = planDesktopOpenTargets({ ...input, resolvedFile });
  const forgeTarget = planForgeOpenTarget({
    ...input,
    clientForgeHost: input.clientForgeHost ?? BUILTIN_CLIENT_FORGE_HOST,
    resolvedFile,
  });
  return forgeTarget ? [...desktopTargets, forgeTarget] : desktopTargets;
}
