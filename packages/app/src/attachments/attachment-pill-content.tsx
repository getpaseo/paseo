import type { ReactNode } from "react";
import type { TFunction } from "i18next";
import React from "react";
import CircleDot from "lucide-react-native/icons/circle-dot";
import FileText from "lucide-react-native/icons/file-text";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import MessageSquareCode from "lucide-react-native/icons/message-square-code";
import MousePointer2 from "lucide-react-native/icons/mouse-pointer-2";
import { withUnistyles } from "react-native-unistyles";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type {
  WorkspaceComposerAttachment,
  WorkspaceFileComposerAttachment,
} from "@/attachments/types";
import type { ForgeSearchItem } from "@getpaseo/protocol/messages";
import { getFileTypeLabel } from "@/attachments/file-types";
import { isPullRequestContextAttachment } from "@/attachments/workspace-attachment-utils";
import { getForgePresentation } from "@/git/forge";
import { getWorkspaceFileAttachmentSubtitle } from "@/attachments/workspace-file";
import { ICON_SIZE, type Theme } from "@/styles/theme";

export interface AttachmentPillContent {
  icon: ReactNode;
  title: string;
  subtitle: string;
}

function getReviewSubtitle(count: number, t: TFunction): string {
  return count === 1
    ? t("message.attachments.commentsOne")
    : t("message.attachments.commentsMany", { count });
}

function getPullRequestContextSubtitle(attachment: WorkspaceComposerAttachment): string {
  if (
    attachment.kind === "forge.change_request_check" ||
    attachment.kind === "github.pull_request_check"
  ) {
    return "Check logs";
  }
  if (
    attachment.kind === "forge.change_request_comment" ||
    attachment.kind === "github.pull_request_comment"
  ) {
    return "Comment";
  }
  return "Review";
}

function getTextAttachmentSubtitle(
  attachment: Extract<AgentAttachment, { type: "text" }>,
  t: TFunction,
): string {
  if (attachment.contextKind === "chat_history") {
    return "Previous conversation";
  }
  return t("message.attachments.text");
}

export function getAgentAttachmentPillContent(
  attachment: AgentAttachment,
  t: TFunction,
): AttachmentPillContent {
  switch (attachment.type) {
    case "review":
      return {
        icon: attachmentReviewIcon,
        title: t("message.attachments.review"),
        subtitle: getReviewSubtitle(attachment.comments.length, t),
      };
    case "forge_change_request": {
      const presentation = getForgePresentation(attachment.forge ?? "github");
      return {
        icon: attachmentGithubPrIcon,
        title: attachment.title,
        subtitle: `${otherRepositoryPrefix(attachment)}${presentation.changeRequestAbbrev} ${presentation.numberPrefix}${attachment.number}`,
      };
    }
    case "github_pr":
      return {
        icon: attachmentGithubPrIcon,
        title: attachment.title,
        subtitle: `PR #${attachment.number}`,
      };
    case "forge_issue":
      return {
        icon: attachmentGithubIssueIcon,
        title: attachment.title,
        subtitle: `${otherRepositoryPrefix(attachment)}Issue #${attachment.number}`,
      };
    case "github_issue":
      return {
        icon: attachmentGithubIssueIcon,
        title: attachment.title,
        subtitle: `Issue #${attachment.number}`,
      };
    case "text":
      if (attachment.externalResource) {
        return {
          icon: attachmentGithubIssueIcon,
          title: attachment.externalResource.title,
          subtitle: `${attachment.externalResource.providerLabel} ${attachment.externalResource.identifier}`,
        };
      }
      return {
        icon: attachmentFileIcon,
        title: attachment.title ?? t("message.attachments.textAttachment"),
        subtitle: getTextAttachmentSubtitle(attachment, t),
      };
    case "uploaded_file":
      return {
        icon: attachmentFileIcon,
        title: attachment.fileName,
        subtitle: getFileTypeLabel(attachment.fileName) ?? t("message.attachments.file"),
      };
  }
}

export function getWorkspaceAttachmentPillContent(
  attachment: WorkspaceComposerAttachment,
  t: TFunction,
): AttachmentPillContent {
  if (attachment.kind === "browser_element") {
    return {
      icon: attachmentBrowserIcon,
      title: attachment.attachment.tag,
      subtitle: t("composer.attachments.element"),
    };
  }
  if (isPullRequestContextAttachment(attachment)) {
    return {
      icon: attachmentFileIcon,
      title: attachment.title,
      subtitle: getPullRequestContextSubtitle(attachment),
    };
  }
  if (attachment.kind === "chat_history") {
    return {
      icon: attachmentFileIcon,
      title: attachment.attachment.title ?? t("message.attachments.textAttachment"),
      subtitle: getTextAttachmentSubtitle(attachment.attachment, t),
    };
  }
  return {
    icon: attachmentReviewIcon,
    title: t("message.attachments.review"),
    subtitle: getReviewSubtitle(attachment.commentCount, t),
  };
}

/** An uploaded file: its name over its type. */
export function getFilePillContent(fileName: string, t: TFunction): AttachmentPillContent {
  return {
    icon: attachmentFileIcon,
    title: fileName,
    subtitle: getFileTypeLabel(fileName) ?? t("message.attachments.file"),
  };
}

/** A file of the workspace: its name over where it is, and which lines. */
export function getWorkspaceFilePillContent(
  attachment: WorkspaceFileComposerAttachment,
): AttachmentPillContent {
  return {
    icon: attachmentFileIcon,
    title: attachment.path.split("/").pop() ?? attachment.path,
    subtitle: getWorkspaceFileAttachmentSubtitle(attachment),
  };
}

/** How a forge item is named: "PR" and "#12", or "issue" and "#12". */
export function getForgeItemReference(item: ForgeSearchItem): {
  isChangeRequest: boolean;
  kindLabel: string;
  numberLabel: string;
} {
  const presentation = getForgePresentation(item.forge ?? "github");
  const isChangeRequest = item.kind === "change_request";
  const numberPrefix = isChangeRequest ? presentation.numberPrefix : presentation.issueNumberPrefix;
  return {
    isChangeRequest,
    kindLabel: isChangeRequest ? presentation.changeRequestAbbrev : "issue",
    numberLabel: `${numberPrefix}${item.number}`,
  };
}

/**
 * An issue or change request picked from a forge: its title over "PR #12" or "Issue #12", or
 * "other-repo PR #12" for one linked from another repository.
 */
export function getForgeItemPillContent(item: ForgeSearchItem): AttachmentPillContent {
  const { isChangeRequest, kindLabel, numberLabel } = getForgeItemReference(item);
  return {
    icon: isChangeRequest ? attachmentGithubPrIcon : attachmentGithubIssueIcon,
    title: item.title,
    subtitle: `${otherRepositoryPrefix(item)}${isChangeRequest ? kindLabel : "Issue"} ${numberLabel}`,
  };
}

/**
 * "custom-ua-logger " for a GitHub item of another repository, so two repositories' `#5` read
 * apart; "" otherwise. A GitHub item carries a repository only when it was looked up in another
 * one (the daemon's search by repository); GitLab and Gitea set it on every item, so theirs stay
 * unlabelled.
 */
function otherRepositoryPrefix(item: { forge?: string; projectPath?: string }): string {
  if ((item.forge ?? "github") !== "github" || !item.projectPath) return "";
  return `${item.projectPath.split("/").at(-1)} `;
}

const ThemedAttachmentFileText = withUnistyles(FileText);
const ThemedAttachmentGitPullRequest = withUnistyles(GitPullRequest);
const ThemedAttachmentCircleDot = withUnistyles(CircleDot);
const ThemedAttachmentMessageSquareCode = withUnistyles(MessageSquareCode);
const ThemedAttachmentMousePointer = withUnistyles(MousePointer2);

const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const attachmentReviewIcon = (
  <ThemedAttachmentMessageSquareCode size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const attachmentGithubPrIcon = (
  <ThemedAttachmentGitPullRequest size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const attachmentGithubIssueIcon = (
  <ThemedAttachmentCircleDot size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const attachmentFileIcon = (
  <ThemedAttachmentFileText size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const attachmentBrowserIcon = (
  <ThemedAttachmentMousePointer size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
