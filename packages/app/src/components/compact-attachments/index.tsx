import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  readLayoutWidth,
  readMeasuredWidthSnapshot,
  useCombinedMeasuredWidthSelection,
  useMeasuredWidth,
  type MeasuredWidthReader,
} from "@/hooks/use-measured-width";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import type { ComboboxDesktopPlacement } from "@/components/ui/combobox";
import type { AttachmentMetadata } from "@/attachments/types";
import { readCurrentViewportSnapshot } from "@/shell-layout/viewport-context";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import { LRUCache } from "@/utils/lru-cache";
import { CHIP_HEIGHT } from "./chip";
import { AttachmentChips } from "./chips";
import { describeKinds } from "./kinds";
import { AttachmentListHost } from "./list-host";
import { AttachmentSummary } from "./summary";
import { canInspect } from "./entries";
import type { AttachmentEntry } from "./types";

export type { AttachmentEntry } from "./types";

/**
 * A message's attachments, in a draft and once it is sent, on one line that is always one chip
 * tall. One attachment is a chip. Several are chips side by side while they all fit the line, and
 * one summary that opens the full list once they would not. Nothing about the width is fixed: a
 * wider chat or composer shows more chips, and narrowing it folds them into the summary.
 *
 * `room` is the width a sent message's line may take, which its bubble cannot give since the
 * bubble hugs the line. Without it the line fills the width of its parent, as the composer's does.
 */
export function CompactAttachments({
  entries,
  disabled = false,
  room,
  listPlacement = "bottom-start",
}: {
  entries: readonly AttachmentEntry[];
  disabled?: boolean;
  room?: MeasuredWidthReader;
  /** Where the list opens from the summary on a wide screen. */
  listPlacement?: ComboboxDesktopPlacement;
}) {
  const [viewedImage, setViewedImage] = useState<AttachmentMetadata | null>(null);
  const viewedImageSource = useMemo<ImageLightboxSource | null>(
    () => (viewedImage ? { type: "attachment", metadata: viewedImage } : null),
    [viewedImage],
  );
  const closeViewer = useCallback(() => setViewedImage(null), []);
  const lineRef = useRef<View>(null);
  // A chip with nothing to open still has its detail, such as a file's path, which it shows in
  // the list on its own. Held by key so the list closes when the entry is removed.
  const [inspectedKey, setInspectedKey] = useState<string | null>(null);
  const inspected = useMemo(
    () => entries.find((entry) => entry.key === inspectedKey) ?? null,
    [entries, inspectedKey],
  );
  // The entry is gone, removed from its own list or by the draft: forget it, so adding it back
  // later does not open the list again.
  if (inspectedKey !== null && inspected === null) setInspectedKey(null);
  const inspectedEntries = useMemo(() => (inspected ? [inspected] : []), [inspected]);
  const closeInspected = useCallback(() => setInspectedKey(null), []);
  const openChip = useCallback((entry: AttachmentEntry) => {
    if (canInspect(entry)) {
      setInspectedKey(entry.key);
      return;
    }
    openAttachmentEntry(entry, setViewedImage);
  }, []);
  const openInspectedEntry = useCallback(
    (entry: AttachmentEntry) => openAttachmentEntry(entry, setViewedImage, closeInspected),
    [closeInspected],
  );

  if (entries.length === 0) return null;
  // A line given its room hugs its chips; otherwise it fills its parent, which is its room.
  const hugs = room !== undefined;
  const several = {
    hugs,
    entries,
    disabled,
    lineRef,
    listPlacement,
    onOpenChip: openChip,
    onViewImage: setViewedImage,
  };
  const severalLine = room ? (
    <SeveralAttachments {...several} room={room} />
  ) : (
    <SeveralInParentWidth {...several} />
  );
  return (
    <>
      {entries.length === 1 ? (
        <AttachmentLine hugs={hugs} lineRef={lineRef}>
          <AttachmentChips entries={entries} disabled={disabled} onOpen={openChip} />
        </AttachmentLine>
      ) : (
        severalLine
      )}
      <AttachmentListHost
        visible={inspected !== null}
        onClose={closeInspected}
        title={inspected?.title ?? ""}
        entries={inspectedEntries}
        disabled={disabled}
        onOpen={openInspectedEntry}
        anchorRef={lineRef}
        placement={listPlacement}
      />
      <AttachmentLightbox source={viewedImageSource} onClose={closeViewer} />
    </>
  );
}

/** Opens what an entry points at: an image in the viewer, anything else by its own action. */
function openAttachmentEntry(
  entry: AttachmentEntry,
  viewImage: (metadata: AttachmentMetadata) => void,
  beforeRun?: () => void,
) {
  const { open } = entry;
  if (open === null) return;
  if (open.type === "image") {
    viewImage(open.metadata);
    return;
  }
  beforeRun?.();
  open.run();
}

/** The one-chip-tall line every representation sits in, so the row never changes height. */
function AttachmentLine({
  hugs,
  lineRef,
  onLayout,
  clips = false,
  children,
}: {
  /** As wide as what it shows, up to its parent; otherwise as wide as its parent. */
  hugs: boolean;
  lineRef?: React.RefObject<View | null>;
  onLayout?: (event: LayoutChangeEvent) => void;
  /** Cut off whatever the chips do not leave room for. */
  clips?: boolean;
  children: ReactNode;
}) {
  const style = useMemo(
    () => [hugs ? styles.lineHugs : styles.line, clips ? styles.clipped : undefined],
    [clips, hugs],
  );
  return (
    <View ref={lineRef} style={style} onLayout={onLayout} testID="attachment-line">
      {children}
    </View>
  );
}

/** Half a pixel: layout rounds widths to the pixel grid, so equal widths can differ by that much. */
const FIT_TOLERANCE = 0.5;
const CHIP_MAX_WIDTH = 260;
const CHIP_BASE_CHROME = 40;
const CHIP_REMOVE_CHROME = 26;
const CHIP_GAP = 6;
const CHIP_TITLE_GLYPH_WIDTH = 6.8;
const CHIP_TYPE_GLYPH_WIDTH = 6.2;
const ATTACHMENT_LINE_HORIZONTAL_CHROME = 72;

const rememberedAttachmentFit = new LRUCache<string, boolean>(128);

function buildAttachmentEntriesKey(entries: readonly AttachmentEntry[]): string {
  return entries
    .map((entry) => `${entry.title.length}:${entry.type?.length ?? 0}:${entry.onRemove ? 1 : 0}`)
    .join(",");
}

function estimateAttachmentChipsWidth(
  entries: readonly AttachmentEntry[],
  fontScale: number,
): number {
  let total = Math.max(0, entries.length - 1) * CHIP_GAP;
  for (const entry of entries) {
    const titleWidth = entry.title.length * CHIP_TITLE_GLYPH_WIDTH * fontScale;
    const typeWidth = entry.type ? entry.type.length * CHIP_TYPE_GLYPH_WIDTH * fontScale + 8 : 0;
    const removeWidth = entry.onRemove ? CHIP_REMOVE_CHROME : 0;
    total += Math.min(CHIP_MAX_WIDTH, CHIP_BASE_CHROME + titleWidth + typeWidth + removeWidth);
  }
  return total;
}

type SeveralAttachmentsProps = Omit<
  Parameters<typeof SeveralAttachments>[0],
  "room" | "onLineLayout"
>;

/** Several attachments on a line as wide as its parent, which is the room it has. */
function SeveralInParentWidth(props: SeveralAttachmentsProps) {
  const lineWidth = useMeasuredWidth(props.lineRef);
  return <SeveralAttachments {...props} room={lineWidth} onLineLayout={lineWidth.onLayout} />;
}

/**
 * Several attachments: chips if they fit the line, the summary if they would not. The chips are
 * always laid out at their natural width, one row, and that width is compared with the room the
 * line has. They fit when it is no greater, so chips that exactly fill the line stay chips.
 *
 * Both are measured before the first frame, so a set that does not fit never paints as chips. A
 * resize is measured only after it is painted, so the line always cuts off what overflows rather
 * than letting it show. While the summary is shown the chips stay laid out, unseen, so the line
 * learns when they fit again. The component exists only while there are several attachments, so
 * the list's open state ends with them rather than reopening when more arrive.
 */
function SeveralAttachments({
  entries,
  disabled,
  hugs,
  room,
  onLineLayout,
  lineRef,
  listPlacement,
  onOpenChip,
  onViewImage,
}: {
  entries: readonly AttachmentEntry[];
  disabled: boolean;
  hugs: boolean;
  room: MeasuredWidthReader;
  onLineLayout?: (event: LayoutChangeEvent) => void;
  lineRef: React.RefObject<View | null>;
  listPlacement: ComboboxDesktopPlacement;
  onOpenChip: (entry: AttachmentEntry) => void;
  onViewImage: (metadata: AttachmentMetadata) => void;
}) {
  const { t } = useTranslation();
  const chipsRef = useRef<View>(null);
  const viewport = readCurrentViewportSnapshot();
  const fontScale = viewport.fontScale || 1;
  const estimatedRoomWidth = Math.max(
    120,
    Math.min(viewport.width, DEFAULT_CONTENT_MAX_WIDTH) - ATTACHMENT_LINE_HORIZONTAL_CHROME,
  );
  const entriesKey = useMemo(() => buildAttachmentEntriesKey(entries), [entries]);
  const estimatedChipsWidth = useMemo(
    () => estimateAttachmentChipsWidth(entries, fontScale),
    [entries, fontScale],
  );
  const fitCacheKey = `${entriesKey}:${Math.round(estimatedRoomWidth / 16)}:${Math.round(fontScale * 100)}`;
  const chips = useMeasuredWidth(chipsRef, { contentKey: entriesKey });
  const [isListOpen, setIsListOpen] = useState(false);
  // Only the answer is state: a resize or chip-width change that does not flip fit renders nothing.
  // Before both widths are measured (e.g. first commit of a split workspace switch), seed from
  // remembered measurements or a deterministic chip-width estimate so overflowing chips paint as
  // the summary immediately without flashing raw chips or leaking a SyncLane layout update.
  const fits = useCombinedMeasuredWidthSelection(room, chips, (roomWidth, chipsWidth) => {
    if (roomWidth !== null && chipsWidth !== null) {
      return chipsWidth <= roomWidth + FIT_TOLERANCE;
    }
    const lookupKey =
      roomWidth !== null
        ? `${entriesKey}:${Math.round(roomWidth / 16)}:${Math.round(fontScale * 100)}`
        : fitCacheKey;
    const remembered = rememberedAttachmentFit.peek(lookupKey);
    if (remembered !== undefined) return remembered;
    return estimatedChipsWidth <= (roomWidth ?? estimatedRoomWidth) + FIT_TOLERANCE;
  });
  useLayoutEffect(() => {
    const roomWidth = readMeasuredWidthSnapshot(room);
    const chipsWidth = readLayoutWidth(chipsRef.current);
    if (roomWidth === null || chipsWidth === null) return;
    const measuredKey = `${entriesKey}:${Math.round(roomWidth / 16)}:${Math.round(fontScale * 100)}`;
    rememberedAttachmentFit.set(measuredKey, chipsWidth <= roomWidth + FIT_TOLERANCE);
  });
  const countLabel = t("composer.queue.attachmentCount", { count: entries.length });
  const kindsLabel = useMemo(
    () => describeKinds(entries, (count) => t("composer.attachments.kindImage", { count })),
    [entries, t],
  );

  const closeList = useCallback(() => setIsListOpen(false), []);
  const openList = useCallback(() => setIsListOpen(true), []);
  const openEntry = useCallback(
    (entry: AttachmentEntry) => {
      // The list stays open beneath the viewer, so closing the image returns to it. Whatever else
      // an attachment opens belongs to the screen beneath the list.
      openAttachmentEntry(entry, onViewImage, closeList);
    },
    [closeList, onViewImage],
  );
  return (
    <AttachmentLine hugs={hugs} lineRef={lineRef} onLayout={onLineLayout} clips>
      <AttachmentChips
        entries={entries}
        disabled={disabled}
        onOpen={onOpenChip}
        rowRef={chipsRef}
        onLayout={chips.onLayout}
        natural
        hidden={!fits}
      />
      {fits ? null : (
        <View style={styles.summarySlot}>
          <AttachmentSummary
            entries={entries}
            countLabel={countLabel}
            kindsLabel={kindsLabel}
            onPress={openList}
          />
          <AttachmentListHost
            visible={isListOpen}
            onClose={closeList}
            title={countLabel}
            entries={entries}
            disabled={disabled}
            onOpen={openEntry}
            anchorRef={lineRef}
            placement={listPlacement}
          />
        </View>
      )}
    </AttachmentLine>
  );
}

const styles = StyleSheet.create(() => {
  const line = {
    height: CHIP_HEIGHT,
    flexDirection: "row",
  } as const;
  return {
    line: { ...line, alignSelf: "stretch" },
    lineHugs: { ...line, alignSelf: "flex-start", flexShrink: 1, minWidth: 0, maxWidth: "100%" },
    clipped: { overflow: "hidden" },
    summarySlot: { flexShrink: 1, minWidth: 0, flexDirection: "row" },
  };
});
