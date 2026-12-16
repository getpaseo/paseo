import type { ComposerAttachment } from "@/attachments/types";
import { forgeIdentityKey } from "@/git/forge-item-identity";
import type { AgentAttachment } from "@getpaseo/protocol/messages";

/**
 * `issue:101` or `change_request:202` for an attachment that points at a forge item of the
 * workspace's repository, `change_request:owner/repo#202` for one of another repository.
 */
export function forgeItemKey(
  attachment: ComposerAttachment | undefined,
  workspaceProjectPath: string | null,
): string | null {
  switch (attachment?.kind) {
    case "forge_issue":
    case "forge_change_request":
    // COMPAT(githubAttachmentKinds): accept legacy persisted attachment kinds
    // until 2027-01-17, when supported floors are >= v0.2.0 and old drafts no
    // longer require them.
    case "github_issue":
    case "github_pr":
      return forgeIdentityKey(attachment.item, workspaceProjectPath);
    case "agent_attachment":
      return agentAttachmentForgeKey(attachment.attachment, workspaceProjectPath);
    default:
      return null;
  }
}

function agentAttachmentForgeKey(
  attachment: AgentAttachment,
  workspaceProjectPath: string | null,
): string | null {
  switch (attachment.type) {
    case "forge_issue":
      return forgeIdentityKey({ ...attachment, kind: "issue" }, workspaceProjectPath);
    case "github_issue":
      return forgeIdentityKey({ kind: "issue", number: attachment.number }, workspaceProjectPath);
    case "forge_change_request":
      return forgeIdentityKey({ ...attachment, kind: "change_request" }, workspaceProjectPath);
    case "github_pr":
      return forgeIdentityKey(
        { kind: "change_request", number: attachment.number },
        workspaceProjectPath,
      );
    default:
      return null;
  }
}
