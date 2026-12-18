import { useMemo, type ReactElement } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { AttachmentMetadata, ComposerAttachment } from "@/attachments/types";
import {
  getAgentAttachmentPillContent,
  getFilePillContent,
  getForgeItemPillContent,
  getForgeItemReference,
  getWorkspaceFilePillContent,
  type AttachmentPillContent,
} from "@/attachments/attachment-pill-content";
import { useDaemonUploadedImages } from "@/attachments/use-daemon-uploaded-image";
import { CompactAttachments, type AttachmentEntry } from "@/components/compact-attachments";
import {
  contentEntry,
  fileKind,
  imageEntry,
  type AttachmentEntryActions,
} from "@/components/compact-attachments/entries";
import { composerWorkspaceAttachment } from "@/composer/attachments/workspace";
import { getWorkspaceFileAttachmentKey } from "@/attachments/workspace-file";
import { getAttachmentKey } from "@/composer/attachments/workspace-cleanup";
import { getPluginResourceAttachmentKey } from "@/plugins/attachments/model";
import { getPluginResourcePillContent } from "@/plugins/attachments/pill";
import { useInstalledPlugins } from "@/plugins/registry";
import type { InstalledPlugin } from "@/plugins/types";
import { useHostRuntimeClient, useHosts } from "@/runtime/host-runtime";

export interface ComposerPendingFile {
  id: number;
  fileName: string;
}

export interface ComposerAttachmentLabels {
  openImage: string;
  removeImage: string;
  removeFile: string;
  openGithub: (kind: string, numberLabel: string) => string;
  removeGithub: (kind: string, numberLabel: string) => string;
}

interface ComposerCompactAttachmentsProps {
  serverId: string;
  attachments: readonly ComposerAttachment[];
  pendingFiles: readonly ComposerPendingFile[];
  /** The glyph a file shows while it uploads. */
  pendingIcon: ReactElement;
  isComposerLocked: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  labels: ComposerAttachmentLabels;
}

/** The composer's draft attachments on a phone: see `CompactAttachments`. */
export function ComposerCompactAttachments(props: ComposerCompactAttachmentsProps) {
  const entries = useComposerAttachmentEntries(props);
  return (
    <View testID="composer-attachment-tray">
      <CompactAttachments
        entries={entries}
        disabled={props.isComposerLocked}
        listPlacement="top-start"
      />
    </View>
  );
}

type UploadedImageWire = Extract<AgentAttachment, { type: "uploaded_file" }>;

/** An image taken back from a queued message, which the host still holds. */
function restoredUploadedImage(attachment: ComposerAttachment): UploadedImageWire | null {
  if (attachment.kind !== "agent_attachment") return null;
  const wire = attachment.attachment;
  return wire.type === "uploaded_file" && wire.role === "image" ? wire : null;
}

function useComposerAttachmentEntries({
  serverId,
  attachments,
  pendingFiles,
  pendingIcon,
  onOpen,
  onRemove,
  labels,
}: ComposerCompactAttachmentsProps): AttachmentEntry[] {
  const { t } = useTranslation();
  const plugins = useInstalledPlugins();
  const hosts = useHosts();
  const client = useHostRuntimeClient(serverId);
  const restoredUploads = useMemo(
    () => attachments.flatMap((attachment) => restoredUploadedImage(attachment) ?? []),
    [attachments],
  );
  const restoredImages = useMemo(
    () =>
      restoredUploads.map((upload) => ({
        id: upload.id,
        fileName: upload.fileName,
        mimeType: upload.mimeType,
        size: upload.size,
        path: upload.path,
        storageType: "daemon-upload" as const,
      })),
    [restoredUploads],
  );
  const restoredMetadata = useDaemonUploadedImages({ images: restoredImages, client, serverId });

  return useMemo(() => {
    const hostLabels = new Map(hosts.map((host) => [host.serverId, host.label]));
    const downloaded = new Map(
      restoredUploads.map((upload, i) => [upload.id, restoredMetadata[i]]),
    );
    const drafts = attachments.map((attachment, index) => {
      const upload = restoredUploadedImage(attachment);
      return describeComposerAttachment({
        serverId,
        attachment,
        downloadedImage: upload ? (downloaded.get(upload.id) ?? null) : null,
        plugins,
        hostLabels,
        labels,
        t,
        index,
        open: () => onOpen(attachment),
        remove: () => onRemove(index),
      });
    });
    const uploading = pendingFiles.map(
      (file): AttachmentEntry => ({
        key: `pending:${file.id}`,
        lead: { type: "icon", icon: pendingIcon },
        title: file.fileName,
        type: "",
        kind: fileKind(file.fileName),
        open: null,
        openLabel: file.fileName,
        onRemove: null,
        removeLabel: "",
        testID: "composer-pending-file-attachment",
      }),
    );
    // A sent message lists its images before its other attachments, so a draft does too.
    const isImage = (entry: AttachmentEntry) => entry.kind.type === "image";
    return [...drafts.filter(isImage), ...drafts.filter((entry) => !isImage(entry)), ...uploading];
  }, [
    attachments,
    hosts,
    labels,
    onOpen,
    onRemove,
    pendingFiles,
    pendingIcon,
    plugins,
    restoredMetadata,
    restoredUploads,
    serverId,
    t,
  ]);
}

interface DescribeComposerAttachmentInput {
  serverId: string;
  attachment: ComposerAttachment;
  /** The host's copy of a restored image, once downloaded. */
  downloadedImage: AttachmentMetadata | null;
  plugins: readonly InstalledPlugin[];
  hostLabels: ReadonlyMap<string, string>;
  labels: ComposerAttachmentLabels;
  t: TFunction;
  index: number;
  open: () => void;
  remove: () => void;
}

function describeComposerAttachment(input: DescribeComposerAttachmentInput): AttachmentEntry {
  const {
    serverId,
    attachment,
    downloadedImage,
    plugins,
    hostLabels,
    labels,
    t,
    index,
    open,
    remove,
  } = input;
  const call = { type: "call", run: open } as const;

  if (attachment.kind === "image") {
    const { metadata } = attachment;
    return imageEntry({
      key: `image:${metadata.id}`,
      metadata,
      fileName: metadata.fileName,
      mimeType: metadata.mimeType,
      untitled: t("composer.attachments.untitledImage"),
      open: { type: "image", metadata },
      openLabel: labels.openImage,
      onRemove: remove,
      removeLabel: labels.removeImage,
      testID: "composer-image-attachment-pill",
    });
  }
  if (attachment.kind === "file") {
    const content = getFilePillContent(attachment.attachment.fileName, t);
    return contentEntry({
      key: `file:${attachment.attachment.id}`,
      content,
      kind: fileKind(content.title, content.subtitle),
      open: null,
      openLabel: content.title,
      onRemove: remove,
      removeLabel: labels.removeFile,
      testID: "composer-file-attachment-pill",
    });
  }
  if (attachment.kind === "workspace_file") {
    const content = getWorkspaceFilePillContent(attachment);
    const kind = fileKind(content.title);
    const key = `workspace-file:${getWorkspaceFileAttachmentKey(attachment)}`;
    return contentEntry({
      key,
      content,
      // The path is for the list; beside the name a chip shows only what kind of file it is.
      type: kind.type === "file" ? kind.fileType : "",
      kind,
      open: null,
      openLabel: content.title,
      onRemove: remove,
      removeLabel: labels.removeFile,
      testID: "composer-workspace-file-attachment-pill",
    });
  }
  if (composerWorkspaceAttachment.is(attachment)) {
    const { content, openLabel, removeLabel, testID } = composerWorkspaceAttachment.describe(
      attachment,
      t,
    );
    return contentEntry({
      key: `workspace:${getAttachmentKey(attachment)}`,
      content,
      open: call,
      openLabel,
      onRemove: remove,
      removeLabel,
      testID,
    });
  }
  if (attachment.kind === "agent_attachment") {
    const wire = attachment.attachment;
    if (restoredUploadedImage(attachment)) {
      const upload = wire as UploadedImageWire;
      return imageEntry({
        key: `restored:${upload.id}`,
        metadata: downloadedImage,
        fileName: upload.fileName,
        mimeType: upload.mimeType,
        untitled: t("composer.attachments.untitledImage"),
        open: downloadedImage ? { type: "image", metadata: downloadedImage } : null,
        openLabel: labels.openImage,
        onRemove: remove,
        removeLabel: labels.removeImage,
        testID: "composer-image-attachment-pill",
      });
    }
    const content = getAgentAttachmentPillContent(wire, t);
    return contentEntry({
      key: `restored:${wire.type}:${index}`,
      content,
      open: call,
      openLabel: content.title,
      onRemove: remove,
      removeLabel: t("composer.attachments.removeAttachment"),
      testID: "composer-restored-attachment-pill",
    });
  }
  if (attachment.kind === "plugin_resource") {
    const sourceServerId = attachment.sourceServerId ?? serverId;
    const plugin =
      plugins.find(
        (candidate) =>
          candidate.serverId === sourceServerId && candidate.id === attachment.pluginId,
      ) ?? null;
    const sourceHostLabel = attachment.sourceServerId
      ? hostLabels.get(attachment.sourceServerId)
      : undefined;
    return pluginEntry({ attachment, plugin, sourceHostLabel, labels, open: call, remove });
  }
  const { kindLabel, numberLabel } = getForgeItemReference(attachment.item);
  return contentEntry({
    key: `${attachment.item.kind}:${attachment.item.number}`,
    content: getForgeItemPillContent(attachment.item),
    open: call,
    openLabel: labels.openGithub(kindLabel, numberLabel),
    onRemove: remove,
    removeLabel: labels.removeGithub(kindLabel, numberLabel),
    testID: "composer-github-attachment-pill",
  });
}

function pluginEntry(input: {
  attachment: Extract<ComposerAttachment, { kind: "plugin_resource" }>;
  plugin: InstalledPlugin | null;
  sourceHostLabel: string | undefined;
  labels: ComposerAttachmentLabels;
  open: AttachmentEntryActions["open"];
  remove: () => void;
}): AttachmentEntry {
  const { attachment, plugin, sourceHostLabel, labels, open, remove } = input;
  const content: AttachmentPillContent & { sourceTitle: string } = getPluginResourcePillContent(
    attachment,
    plugin,
  );
  return contentEntry({
    key: getPluginResourceAttachmentKey(attachment),
    // The compact row can truncate the title. Keep the remote host at the start.
    content: sourceHostLabel
      ? { ...content, title: `${sourceHostLabel} · ${content.title}` }
      : content,
    type: attachment.item.identifier.trim(),
    open,
    openLabel: labels.openGithub(content.sourceTitle, attachment.item.identifier),
    onRemove: remove,
    removeLabel: labels.removeGithub(content.sourceTitle, attachment.item.identifier),
    testID: "composer-plugin-resource-attachment-pill",
  });
}
