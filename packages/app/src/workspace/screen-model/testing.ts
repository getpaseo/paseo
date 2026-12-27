import type { WorkspaceRef } from "@/workspace/ref";
import { createWorkspaceHostPort } from "./internal/production-host";
import { createWorkspaceScreenModel, type WorkspaceScreenModel } from "./internal/model";

/** A model on the production host for tests that render components needing a model, not its toasts. */
export function createTestWorkspaceScreenModel(workspace: WorkspaceRef): WorkspaceScreenModel {
  return createWorkspaceScreenModel(
    workspace,
    createWorkspaceHostPort({
      onUserAction: () => {},
      reportCopy: () => {},
      reportTerminal: () => {},
      reportScriptFailure: () => {},
    }),
  );
}
