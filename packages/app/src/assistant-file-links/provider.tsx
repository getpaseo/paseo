import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  type MutableRefObject,
  type ReactNode,
} from "react";
import React from "react";
import type { ToastApi } from "@/components/toast-host";
import type { OpenFileDisposition } from "@/workspace/file-open";
import type { WorkspaceRef } from "@/workspace/ref";
import type { InlinePathTarget } from "./parse";
import type { AssistantFileLinkContext, GetDirectorySuggestions } from "./resolver";

export interface AssistantFileLinkDaemonClient {
  readFileConditional?: import("@getpaseo/client/internal/daemon-client").DaemonClient["readFileConditional"];
  getDirectorySuggestions: GetDirectorySuggestions;
  /** Without it, a link to a folder is taken for a file. */
  listDirectory?: (root: string, path: string) => Promise<unknown>;
}

export interface AssistantFileLinkResolverConfig {
  client?: AssistantFileLinkDaemonClient | null;
  serverId?: string;
  /** The workspace the Markdown belongs to, for actions that change its panes. */
  workspace?: WorkspaceRef;
  workspaceRoot?: string;
  /**
   * `non_git` workspaces are broad directories. Speculative inline-code paths
   * are not linkified there; see `prepareMarkdownSource`.
   */
  projectKind?: "git" | "non_git" | "directory" | null;
  relativePathBase?: string;
  onOpenWorkspaceFile?: (target: InlinePathTarget, disposition: OpenFileDisposition) => void;
  onOpenBrowserUrl?: (url: string) => void;
  toast?: ToastApi | null;
}

export interface AssistantFileLinkResolverProviderProps extends AssistantFileLinkResolverConfig {
  children: ReactNode;
}

export interface AssistantFileLinkResolverContextValue {
  configRef: MutableRefObject<AssistantFileLinkResolverConfig>;
  getDirectorySuggestions: GetDirectorySuggestions;
  /** Part of the value identity: when it changes, nested providers and parts must re-read it. */
  projectKind: AssistantFileLinkResolverConfig["projectKind"];
}

const AssistantFileLinkResolverContext =
  createContext<AssistantFileLinkResolverContextValue | null>(null);

export function useAssistantFileLinkEnvironmentBridge() {
  const value = useContext(AssistantFileLinkResolverContext);
  return useCallback(
    (children: ReactNode) => (
      <AssistantFileLinkResolverContext.Provider value={value}>
        {children}
      </AssistantFileLinkResolverContext.Provider>
    ),
    [value],
  );
}

export function AssistantFileLinkResolverProvider({
  client,
  serverId,
  workspace,
  workspaceRoot,
  projectKind,
  relativePathBase,
  onOpenWorkspaceFile,
  onOpenBrowserUrl,
  toast,
  children,
}: AssistantFileLinkResolverProviderProps) {
  // An inner provider that omits projectKind must not hide the workspace's kind.
  const inheritedProjectKind = useContext(AssistantFileLinkResolverContext)?.projectKind;
  const resolvedProjectKind = projectKind === undefined ? inheritedProjectKind : projectKind;
  const configRef = useRef<AssistantFileLinkResolverConfig>({
    client,
    serverId,
    workspace,
    workspaceRoot,
    projectKind: resolvedProjectKind,
    relativePathBase,
    onOpenWorkspaceFile,
    onOpenBrowserUrl,
    toast,
  });
  configRef.current = {
    client,
    serverId,
    workspace,
    workspaceRoot,
    projectKind: resolvedProjectKind,
    relativePathBase,
    onOpenWorkspaceFile,
    onOpenBrowserUrl,
    toast,
  };

  const getDirectorySuggestions = useCallback<GetDirectorySuggestions>(async (input) => {
    const activeClient = configRef.current.client;
    if (!activeClient) {
      return { entries: [], error: null };
    }

    const result = await activeClient.getDirectorySuggestions(input);
    return { entries: result.entries, error: result.error };
  }, []);

  const value = useMemo<AssistantFileLinkResolverContextValue>(
    () => ({ configRef, getDirectorySuggestions, projectKind: resolvedProjectKind }),
    [getDirectorySuggestions, resolvedProjectKind],
  );

  return (
    <AssistantFileLinkResolverContext.Provider value={value}>
      {children}
    </AssistantFileLinkResolverContext.Provider>
  );
}

export function useAssistantFileLinkResolverContext(): AssistantFileLinkResolverContextValue {
  const context = useContext(AssistantFileLinkResolverContext);
  return context ?? EMPTY_CONTEXT;
}

export type { AssistantFileLinkContext };

const EMPTY_CONTEXT: AssistantFileLinkResolverContextValue = {
  configRef: { current: {} },
  getDirectorySuggestions: async () => ({ entries: [], error: null }),
  projectKind: undefined,
};

export function useAssistantFileLinkEnvironment() {
  return useAssistantFileLinkResolverContext().configRef.current;
}
