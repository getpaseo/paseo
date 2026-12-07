import type { ComposerAttachment } from "@/attachments/types";
import type { AgentAttachment } from "@getpaseo/protocol/messages";

/** `issue:101` or `change_request:202` for an attachment that points at a forge item. */
export function forgeItemKey(attachment: ComposerAttachment | undefined): string | null {
  switch (attachment?.kind) {
    case "forge_issue":
    case "forge_change_request":
    // COMPAT(githubAttachmentKinds): accept legacy persisted attachment kinds
    // until 2027-01-17, when supported floors are >= v0.2.0 and old drafts no
    // longer require them.
    case "github_issue":
    case "github_pr":
      return `${attachment.item.kind}:${attachment.item.number}`;
    case "agent_attachment":
      return agentAttachmentForgeKey(attachment.attachment);
    default:
      return null;
  }
}

function agentAttachmentForgeKey(attachment: AgentAttachment): string | null {
  switch (attachment.type) {
    case "forge_issue":
    case "github_issue":
      return `issue:${attachment.number}`;
    case "forge_change_request":
    case "github_pr":
      return `change_request:${attachment.number}`;
    default:
      return null;
  }
}
