import React, { createContext, useContext, type ReactElement, type ReactNode } from "react";
import invariant from "tiny-invariant";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceScreenModel } from "@/workspace/screen-model";

const WorkspaceRefContext = createContext<WorkspaceRef | null>(null);
const WorkspaceScreenModelContext = createContext<WorkspaceScreenModel | null>(null);

export function WorkspaceProvider({
  workspace,
  model,
  children,
}: {
  workspace: WorkspaceRef;
  model?: WorkspaceScreenModel;
  children: ReactNode;
}): ReactElement {
  const content = (
    <WorkspaceRefContext.Provider value={workspace}>{children}</WorkspaceRefContext.Provider>
  );
  if (!model) {
    return content;
  }
  return (
    <WorkspaceScreenModelContext.Provider value={model}>
      {content}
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
  invariant(model, "WorkspaceProvider with model is required");
  return model;
}

/** Returns the enclosing workspace screen's model if present, or null. */
export function useWorkspaceScreenModelIfAny(): WorkspaceScreenModel | null {
  return useContext(WorkspaceScreenModelContext);
}
