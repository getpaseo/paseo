import React, {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  type ReactNode,
} from "react";
import { useScopedValue } from "@/hooks/use-scoped-state";
import { useSessionStore } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";

interface WorkspaceFocusContextValue {
  workspaceKey: string | null;
  unfocusPane: (workspaceKey: string) => string | null;
  restorePaneFocus: (workspaceKey: string, token: string) => void;
}

export interface WorkspaceFocusRestoration {
  unfocus: () => void;
  restore: () => void;
}

const WorkspaceFocusContext = createContext<WorkspaceFocusContextValue | null>(null);

const noopFocusRestoration: WorkspaceFocusRestoration = {
  unfocus: () => {},
  restore: () => {},
};

export function WorkspaceFocusProvider({
  workspaceKey,
  children,
}: {
  workspaceKey: string | null;
  children: ReactNode;
}) {
  const unfocusPane = useWorkspaceLayoutStore((state) => state.unfocusPane);
  const restorePaneFocus = useWorkspaceLayoutStore((state) => state.restorePaneFocus);
  const value = useMemo<WorkspaceFocusContextValue>(
    () => ({
      workspaceKey,
      unfocusPane,
      restorePaneFocus,
    }),
    [restorePaneFocus, unfocusPane, workspaceKey],
  );

  return <WorkspaceFocusContext.Provider value={value}>{children}</WorkspaceFocusContext.Provider>;
}

export function useWorkspaceFocusRestoration(): WorkspaceFocusRestoration {
  const context = useContext(WorkspaceFocusContext);
  const tokenRef = useScopedValue(context, React.createRef<string>);

  const restore = useCallback(() => {
    const token = tokenRef.current;
    if (!context?.workspaceKey || !token) {
      tokenRef.current = null;
      return;
    }
    tokenRef.current = null;
    context.restorePaneFocus(context.workspaceKey, token);
  }, [context, tokenRef]);

  const unfocus = useCallback(() => {
    if (!context?.workspaceKey || tokenRef.current) {
      return;
    }
    tokenRef.current = context.unfocusPane(context.workspaceKey);
  }, [context, tokenRef]);

  useLayoutEffect(() => restore, [restore]);

  return context ? { unfocus, restore } : noopFocusRestoration;
}

// Mount only with the focused workspace content. A loading or recovery gate
// has no focused pane, even when its route and the host shell are still active.
export function WorkspaceSessionFocus({
  serverId,
  tab,
}: {
  serverId: string;
  tab: Pick<WorkspaceTab, "target"> | null;
}) {
  const target = tab?.target;
  const agentId = target?.kind === "agent" ? target.agentId : null;
  const terminalId = target?.kind === "terminal" ? target.terminalId : null;
  useLayoutEffect(() => {
    const session = useSessionStore.getState();
    session.setFocusedAgentId(serverId, agentId);
    session.setFocusedTerminalId(serverId, terminalId);
  }, [serverId, agentId, terminalId]);
  useLayoutEffect(
    () => () => {
      const session = useSessionStore.getState();
      session.setFocusedAgentId(serverId, null);
      session.setFocusedTerminalId(serverId, null);
    },
    [serverId],
  );
  return null;
}
