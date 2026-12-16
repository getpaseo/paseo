import type { normalizeWorkspaceDescriptor } from "@/stores/session-store";
import type { MessagePayload } from "@/composer/types";
import type { AgentAttachment } from "@getpaseo/protocol/messages";

export function isEmptyWorkspaceSubmission(payload: MessagePayload): boolean {
  return !payload.text.trim() && payload.attachments.length === 0;
}

export interface CreateEmptyWorkspaceInput {
  payload: MessagePayload;
  ensureWorkspace: (input: {
    cwd: string;
    prompt: string;
    attachments: AgentAttachment[];
    withInitialAgent: boolean;
  }) => Promise<ReturnType<typeof normalizeWorkspaceDescriptor>>;
  serverId: string;
  retireWorkspace: (workspaceId: string) => Promise<void>;
  navigate: (serverId: string, workspaceId: string) => void;
}

export async function runCreateEmptyWorkspace(input: CreateEmptyWorkspaceInput): Promise<void> {
  const { payload, ensureWorkspace, serverId, navigate } = input;
  const ensuredWorkspace = await ensureWorkspace({
    cwd: payload.cwd,
    prompt: "",
    attachments: [],
    withInitialAgent: false,
  });
  const retire = async () => input.retireWorkspace(ensuredWorkspace.id);
  try {
    await retire();
  } catch (error) {
    console.warn("[NewWorkspace] Could not retire the completed empty workspace draft", error);
    void retire().catch((retryError) =>
      console.warn("[NewWorkspace] Empty workspace cleanup retry failed", retryError),
    );
  }
  navigate(serverId, ensuredWorkspace.id);
}
