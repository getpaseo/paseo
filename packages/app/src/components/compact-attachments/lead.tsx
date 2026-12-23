import { useMemo } from "react";
import { Image, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { AttachmentMetadata } from "@/attachments/types";
import { useAttachmentPreviewUrl } from "@/attachments/use-attachment-preview-url";
import type { AttachmentLead } from "./types";

/** An attachment's leading glyph or image, in a square of `size`. */
export function AttachmentLeadView({
  lead,
  size,
  radius,
}: {
  lead: AttachmentLead;
  size: number;
  radius: number;
}) {
  if (lead.type === "icon") {
    return <IconLead icon={lead.icon} size={size} />;
  }
  if (lead.metadata === null) {
    return <ImageLeadPlaceholder size={size} radius={radius} />;
  }
  return <ImageLead metadata={lead.metadata} size={size} radius={radius} />;
}

function IconLead({ icon, size }: { icon: React.ReactNode; size: number }) {
  return <View style={[styles.square, { width: size, height: size }]}>{icon}</View>;
}

function ImageLead({
  metadata,
  size,
  radius,
}: {
  metadata: NonNullable<Extract<AttachmentLead, { type: "image" }>["metadata"]>;
  size: number;
  radius: number;
}) {
  const source = useAttachmentImageSource(metadata);
  if (!source) {
    return <ImageLeadPlaceholder size={size} radius={radius} />;
  }
  return (
    <Image
      source={source}
      resizeMode="cover"
      style={[styles.image, { width: size, height: size, borderRadius: radius }]}
    />
  );
}

/** The image source of a stored attachment, null until its preview URL resolves. */
function useAttachmentImageSource(metadata: AttachmentMetadata): { uri: string } | null {
  const preview = useAttachmentPreviewUrl(metadata);
  const uri = preview.status === "ready" ? preview.url : null;
  return useMemo(() => (uri ? { uri } : null), [uri]);
}

function ImageLeadPlaceholder({ size, radius }: { size: number; radius: number }) {
  return <View style={[styles.placeholder, { width: size, height: size, borderRadius: radius }]} />;
}

const styles = StyleSheet.create((theme) => ({
  square: { alignItems: "center", justifyContent: "center" },
  image: { overflow: "hidden" },
  placeholder: { backgroundColor: theme.colors.surface2 },
}));
