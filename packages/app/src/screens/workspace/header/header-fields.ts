import type { CheckoutStatusPayload } from "@/git/use-status-query";
import {
  resolveWorkspaceHeaderRenderState,
  type WorkspaceHeaderCheckoutState,
} from "@/screens/workspace/workspace-header-source";
import type { WorkspaceDescriptor } from "@/stores/session-store";

/** What the headers say about a workspace. Its checkout half also drives the screen's git actions. */
export interface WorkspaceHeaderFields {
  isLoading: boolean;
  title: string;
  subtitle: string | null;
  isSubtitleDistinct: boolean;
  isGitCheckout: boolean;
  currentBranchName: string | null;
}

interface CheckoutStatusInput {
  isLoading: boolean;
  isError: boolean;
  data: CheckoutStatusPayload | undefined;
}

function toCheckoutState(status: CheckoutStatusInput): WorkspaceHeaderCheckoutState {
  if (status.isLoading) {
    return { kind: "pending" };
  }
  if (status.isError || !status.data) {
    return { kind: "error" };
  }
  return {
    kind: "ready",
    checkout: { isGit: status.data.isGit, currentBranch: status.data.currentBranch },
  };
}

export function deriveWorkspaceHeaderFields(input: {
  workspace: WorkspaceDescriptor | null;
  checkoutStatus: CheckoutStatusInput;
}): WorkspaceHeaderFields {
  const renderState = resolveWorkspaceHeaderRenderState({
    workspace: input.workspace,
    checkoutState: toCheckoutState(input.checkoutStatus),
  });
  if (renderState.kind !== "ready") {
    return {
      isLoading: true,
      title: "",
      subtitle: null,
      isSubtitleDistinct: false,
      isGitCheckout: false,
      currentBranchName: null,
    };
  }
  return {
    isLoading: false,
    title: renderState.title,
    subtitle: renderState.subtitle,
    isSubtitleDistinct: renderState.isSubtitleDistinct,
    isGitCheckout: renderState.isGitCheckout,
    currentBranchName: renderState.currentBranchName,
  };
}
