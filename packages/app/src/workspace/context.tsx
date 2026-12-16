import React, { createContext, useContext, type ReactElement, type ReactNode } from "react";
import invariant from "tiny-invariant";
import type { WorkspaceRef } from "@/workspace/ref";

const WorkspaceRefContext = createContext<WorkspaceRef | null>(null);

export function WorkspaceProvider({
  workspace,
  children,
}: {
  workspace: WorkspaceRef;
  children: ReactNode;
}): ReactElement {
  return <WorkspaceRefContext.Provider value={workspace}>{children}</WorkspaceRefContext.Provider>;
}

/** Returns the enclosing workspace's identity. Throws outside a workspace. */
export function useWorkspaceRef(): WorkspaceRef {
  const workspace = useContext(WorkspaceRefContext);
  invariant(workspace, "WorkspaceProvider is required");
  return workspace;
}
