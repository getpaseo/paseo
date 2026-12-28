import React, { createContext, useContext, type ReactElement, type ReactNode } from "react";
import invariant from "tiny-invariant";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceScreenModel } from "@/workspace/screen-model";

const WorkspaceRefContext = createContext<WorkspaceRef | null>(null);
const WorkspaceScreenModelContext = createContext<WorkspaceScreenModel | null>(null);

export function WorkspaceProvider({
  workspace,
  children,
}: {
  workspace: WorkspaceRef;
  children: ReactNode;
}): ReactElement {
  return <WorkspaceRefContext.Provider value={workspace}>{children}</WorkspaceRefContext.Provider>;
}

export function WorkspaceScreenModelProvider({
  model,
  children,
}: {
  model: WorkspaceScreenModel;
  children: ReactNode;
}): ReactElement {
  return (
    <WorkspaceScreenModelContext.Provider value={model}>
      {children}
    </WorkspaceScreenModelContext.Provider>
  );
}

/** Returns the enclosing workspace's identity. Throws outside a workspace. */
export function useWorkspaceRef(): WorkspaceRef {
  const workspace = useContext(WorkspaceRefContext);
  invariant(workspace, "WorkspaceProvider is required");
  return workspace;
}

/** Returns the enclosing workspace screen's model. Throws outside a workspace screen. */
export function useWorkspaceScreenModel(): WorkspaceScreenModel {
  const model = useContext(WorkspaceScreenModelContext);
  invariant(model, "WorkspaceScreenModelProvider is required");
  return model;
}

/** Returns the enclosing workspace screen's model, or null outside a workspace screen. */
export function useOptionalWorkspaceScreenModel(): WorkspaceScreenModel | null {
  return useContext(WorkspaceScreenModelContext);
}
