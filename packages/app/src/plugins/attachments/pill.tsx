import type { InstalledPlugin } from "../types";
import type { ReactNode } from "react";
import { withUnistyles } from "react-native-unistyles";
import type { AttachmentPillContent } from "@/attachments/attachment-pill-content";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { PluginSerializableIcon } from "@getpaseo/plugin";
import { PluginIconView } from "../icons";
import type { PluginResourceComposerAttachment } from "./model";

const iconColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function ResourceIcon({ icon, color = "" }: { icon: PluginSerializableIcon; color?: string }) {
  return <PluginIconView icon={icon} size={ICON_SIZE.sm} color={color} />;
}

const ThemedResourceIcon = withUnistyles(ResourceIcon);

/** A plugin's attachment: its title over the source it came from. */
export function getPluginResourcePillContent(
  attachment: PluginResourceComposerAttachment,
  plugin: InstalledPlugin | null,
): AttachmentPillContent & { sourceTitle: string; icon: ReactNode } {
  const source = plugin?.attachmentSources.find(
    (candidate) => candidate.id === attachment.sourceId,
  );
  // Remote labels retain their source host even if that plugin is also installed here.
  const sourceTitle =
    !attachment.sourceServerId && plugin && source
      ? plugin.i18n.resolve(source.title, plugin.locale)
      : attachment.sourceTitle;
  return {
    sourceTitle,
    icon: <ThemedResourceIcon icon={attachment.sourceIcon} uniProps={iconColorMapping} />,
    title: attachment.item.title,
    subtitle: `${sourceTitle} ${attachment.item.identifier}`,
  };
}
