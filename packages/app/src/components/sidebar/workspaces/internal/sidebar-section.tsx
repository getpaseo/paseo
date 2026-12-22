import { memo, useCallback, useMemo, useSyncExternalStore, type MutableRefObject } from "react";
import { router, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
import Plus from "lucide-react-native/icons/plus";
import type { DraggableRenderItemInfo } from "@/components/draggable-list";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import {
  SidebarFilterEmptyState,
  SidebarProjectEmptyState,
} from "@/components/sidebar/empty-states";
import { SidebarAgentListSkeleton } from "@/components/sidebar-agent-list-skeleton";
import { resolveSidebarGroupVisibility } from "@/components/sidebar/sidebar-group-visibility";
import { sidebarGroupStyles } from "@/components/sidebar/sidebar-group-header";
import { SidebarGroupLink, SidebarShowMoreLink } from "@/components/sidebar/sidebar-group-link";
import { useSidebarGroupReveal } from "@/components/sidebar/sidebar-list-scroll";
import { SidebarSectionBody } from "@/components/sidebar/sidebar-section-header";
import type { ToggleSidebarWorkspacePin } from "@/hooks/use-sidebar-workspace-pin";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { resolveProjectCreateHost } from "@/utils/sidebar-project-row-model";
import { useSidebarModelStores } from "./model-provider";
import { SidebarDragSequence } from "./sidebar-drag-sequence";
import { SidebarHeader } from "./sidebar-header";
import { SidebarWorkspaceRow } from "./sidebar-workspace-row";
import type {
  Block,
  CreateTarget,
  Fold,
  ResolvedSectionRows,
  RowOrder,
  SectionOrder,
  SectionRowVisibility,
  SidebarRowPlacement,
  SidebarSection,
} from "./types";

const NOOP = () => {};
const EMPTY_WATCHED_KEYS: readonly string[] = [];
const rowKeyExtractor = (row: SidebarRowPlacement) => row.key;
const sectionKeyExtractor = (section: SidebarSection) => section.orderKey ?? section.key;

/**
 * Resolves a section's visible rows against active selection. Sections with no hidden rows
 * (`null` or `kind === "all"`) never subscribe to `selectionStore`; `collapsed` and `truncated`
 * sections subscribe strictly to their hidden/overflow keys.
 */
function useResolvedSectionRows(rows: SectionRowVisibility | null): ResolvedSectionRows {
  const stores = useSidebarModelStores();
  const watchedKeys = useMemo(() => {
    if (rows === null || rows.kind === "all") return EMPTY_WATCHED_KEYS;
    const source = rows.kind === "collapsed" ? rows.hiddenItems : rows.overflowItems;
    return source.map((row) => row.key);
  }, [rows]);

  const subscribe = useCallback(
    (listener: () => void) =>
      watchedKeys.length > 0 ? stores.selectionStore.subscribeKeys(watchedKeys, listener) : NOOP,
    [stores, watchedKeys],
  );

  const getSnapshot = useCallback(() => {
    if (watchedKeys.length === 0) return null;
    const activeKey = stores.selectionStore.getEffectiveKey();
    if (activeKey !== null && watchedKeys.includes(activeKey)) {
      return activeKey;
    }
    return null;
  }, [stores, watchedKeys]);

  const matchedKey = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(() => resolveSidebarGroupVisibility(rows, matchedKey), [matchedKey, rows]);
}

export interface SidebarSectionCallbacks {
  onToggleFold: (fold: Fold) => void;
  onToggleMore: (expandKey: string) => void;
  onReorderRows: (order: RowOrder, reorderedVisibleKeys: string[]) => void;
  onReorderSections: (order: SectionOrder, reorderedVisibleKeys: string[]) => void;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  onBeforeCreateNavigate?: () => void;
  onAddProject?: () => void;
  onImportSession?: () => void;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
}

export interface SidebarSectionViewProps {
  section: SidebarSection;
  callbacks: SidebarSectionCallbacks;
  drag?: () => void;
  isDragging?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}

/**
 * One generic recursive section renderer for every sidebar section and group.
 * Resolves `section.rows` visibility (`all | collapsed | truncated`) and renders `section.body`
 * blocks (`sections | empty | create`) purely from section data and declared layout capabilities.
 */
export const SidebarSectionView = memo(function SidebarSectionView({
  section,
  callbacks,
  drag,
  isDragging = false,
  dragHandleProps,
}: SidebarSectionViewProps) {
  if (section.layout === "section") {
    return <TopLevelSectionView section={section} callbacks={callbacks} />;
  }

  return (
    <GroupSectionView
      section={section}
      callbacks={callbacks}
      drag={drag}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
    />
  );
});

function SectionMoreLink({
  expandKey,
  more,
  onToggleMore,
}: {
  expandKey: string | null;
  more: ResolvedSectionRows["more"];
  onToggleMore: (expandKey: string) => void;
}) {
  const handlePress = useCallback(() => {
    if (expandKey !== null) {
      onToggleMore(expandKey);
    }
  }, [expandKey, onToggleMore]);

  if (!more) return null;
  return (
    <SidebarShowMoreLink
      expanded={more.expanded}
      hiddenCount={more.hiddenCount}
      onPress={handlePress}
      testID={more.testID}
    />
  );
}

function TopLevelSectionView({
  section,
  callbacks,
}: {
  section: SidebarSection;
  callbacks: SidebarSectionCallbacks;
}) {
  const resolved = useResolvedSectionRows(section.rows);
  const hasRowList = resolved.listTestID !== null;
  const hasContent =
    resolved.leading !== null || hasRowList || section.body.length > 0 || resolved.more !== null;

  let rowListNode = null;
  if (resolved.listTestID !== null) {
    rowListNode =
      resolved.order !== null ? (
        <DraggableRowsBlock
          items={resolved.items}
          order={resolved.order}
          testID={resolved.listTestID}
          callbacks={callbacks}
        />
      ) : (
        <View testID={resolved.listTestID}>
          {resolved.items.map((row) => (
            <SidebarWorkspaceRow
              key={row.key}
              row={row}
              onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
            />
          ))}
        </View>
      );
  }

  const bodyNodes = (
    <>
      {resolved.leading ? (
        <SidebarWorkspaceRow
          key={resolved.leading.key}
          row={resolved.leading}
          onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
        />
      ) : null}
      {rowListNode}
      {section.body.map((block, index) => (
        <SectionBlockView key={blockKey(block, index)} block={block} callbacks={callbacks} />
      ))}
      <SectionMoreLink
        expandKey={section.expandKey}
        more={resolved.more}
        onToggleMore={callbacks.onToggleMore}
      />
    </>
  );

  let effectiveBodySpacing = section.bodySpacing;
  if (section.rows !== null) {
    effectiveBodySpacing = hasContent
      ? { first: "row", last: resolved.more ? "link" : "row" }
      : undefined;
  }

  let wrappedBody = null;
  if (hasContent) {
    wrappedBody = effectiveBodySpacing ? (
      <SidebarSectionBody first={effectiveBodySpacing.first} last={effectiveBodySpacing.last}>
        {bodyNodes}
      </SidebarSectionBody>
    ) : (
      bodyNodes
    );
  }

  const inner = (
    <>
      {section.header ? (
        <SidebarHeader
          header={section.header}
          peek={resolved.leading !== null}
          onToggleFold={callbacks.onToggleFold}
          onBeforeCreateNavigate={callbacks.onBeforeCreateNavigate}
        />
      ) : null}
      {wrappedBody}
    </>
  );

  if (section.testID) {
    return <View testID={section.testID}>{inner}</View>;
  }
  return inner;
}

function GroupSectionView({
  section,
  callbacks,
  drag,
  isDragging,
  dragHandleProps,
}: {
  section: SidebarSection;
  callbacks: SidebarSectionCallbacks;
  drag?: () => void;
  isDragging: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}) {
  const groupReveal = useSidebarGroupReveal();
  const resolved = useResolvedSectionRows(section.rows);

  let content = null;
  if (resolved.listTestID === null) {
    content = (
      <>
        {resolved.leading ? (
          <View testID={resolved.leadingListTestID}>
            <SidebarWorkspaceRow
              key={resolved.leading.key}
              row={resolved.leading}
              onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
            />
          </View>
        ) : null}
        {section.body.map((block, index) => (
          <SectionBlockView key={blockKey(block, index)} block={block} callbacks={callbacks} />
        ))}
        <SectionMoreLink
          expandKey={section.expandKey}
          more={resolved.more}
          onToggleMore={callbacks.onToggleMore}
        />
      </>
    );
  } else if (resolved.order === null) {
    content = (
      <View testID={resolved.listTestID}>
        {resolved.leading ? (
          <SidebarWorkspaceRow
            key={resolved.leading.key}
            row={resolved.leading}
            onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
          />
        ) : null}
        {resolved.items.map((row) => (
          <SidebarWorkspaceRow
            key={row.key}
            row={row}
            onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
          />
        ))}
        <SectionMoreLink
          expandKey={section.expandKey}
          more={resolved.more}
          onToggleMore={callbacks.onToggleMore}
        />
      </View>
    );
  } else {
    content = (
      <>
        {resolved.leading ? (
          <SidebarWorkspaceRow
            key={resolved.leading.key}
            row={resolved.leading}
            onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
          />
        ) : null}
        <DraggableRowsBlock
          items={resolved.items}
          order={resolved.order}
          testID={resolved.listTestID}
          callbacks={callbacks}
        />
        <SectionMoreLink
          expandKey={section.expandKey}
          more={resolved.more}
          onToggleMore={callbacks.onToggleMore}
        />
      </>
    );
  }

  return (
    <View
      ref={groupReveal.ref}
      onLayout={groupReveal.onLayout}
      collapsable={false}
      role={section.accessibilityLabel ? "group" : undefined}
      accessibilityLabel={section.accessibilityLabel}
      style={
        section.depth
          ? [sidebarGroupStyles.block, styles.nested(section.depth)]
          : sidebarGroupStyles.block
      }
      testID={section.testID}
    >
      {section.header ? (
        <SidebarHeader
          header={section.header}
          onToggleFold={callbacks.onToggleFold}
          onExpand={groupReveal.expanding}
          onBeforeCreateNavigate={callbacks.onBeforeCreateNavigate}
          drag={drag}
          isDragging={isDragging}
          dragHandleProps={dragHandleProps}
        />
      ) : null}
      {content}
    </View>
  );
}

function blockKey(block: Block, index: number): string {
  switch (block.kind) {
    case "sections":
      return `sections:${block.testID ?? index}`;
    case "empty":
      return `empty:${block.view}`;
    case "create":
      return `create:${block.target.ghostTestID}`;
  }
}

function SectionBlockView({
  block,
  callbacks,
}: {
  block: Block;
  callbacks: SidebarSectionCallbacks;
}) {
  switch (block.kind) {
    case "sections":
      if (block.order !== null) {
        return (
          <DraggableSectionsBlock
            items={block.items}
            order={block.order}
            testID={block.testID}
            callbacks={callbacks}
          />
        );
      }
      return (
        <UnorderedSectionsBlock items={block.items} testID={block.testID} callbacks={callbacks} />
      );

    case "empty":
      if (block.view === "clearFilters") {
        return <SidebarFilterEmptyState />;
      }
      if (block.view === "loading") {
        return <SidebarAgentListSkeleton inset={false} />;
      }
      return (
        <SidebarProjectEmptyState
          onAddProject={callbacks.onAddProject}
          onImportSession={callbacks.onImportSession}
        />
      );

    case "create":
      return (
        <NewWorkspaceGhostRow
          target={block.target}
          onBeforeCreateNavigate={callbacks.onBeforeCreateNavigate}
        />
      );
  }
}

function DraggableRowsBlock({
  items,
  order,
  testID,
  callbacks,
}: {
  items: readonly SidebarRowPlacement[];
  order: RowOrder;
  testID: string;
  callbacks: SidebarSectionCallbacks;
}) {
  const { onToggleWorkspacePin, onReorderRows, parentGestureRef, dragGestureHostActive } =
    callbacks;

  const renderRow = useCallback(
    ({ item, drag, isActive, dragHandleProps }: DraggableRenderItemInfo<SidebarRowPlacement>) => (
      <SidebarWorkspaceRow
        row={item}
        onToggleWorkspacePin={onToggleWorkspacePin}
        drag={drag}
        isDragging={isActive}
        dragHandleProps={dragHandleProps}
      />
    ),
    [onToggleWorkspacePin],
  );

  const handleReorderKeys = useCallback(
    (keys: string[]) => {
      onReorderRows(order, keys);
    },
    [onReorderRows, order],
  );

  return (
    <SidebarDragSequence
      items={items}
      keyExtractor={rowKeyExtractor}
      renderItem={renderRow}
      onReorderKeys={handleReorderKeys}
      testID={testID}
      extraData={onToggleWorkspacePin}
      parentGestureRef={parentGestureRef}
      dragGestureHostActive={dragGestureHostActive}
    />
  );
}

function UnorderedSectionsBlock({
  items,
  testID,
  callbacks,
}: {
  items: readonly SidebarSection[];
  testID?: string;
  callbacks: SidebarSectionCallbacks;
}) {
  const children = items.map((child) => (
    <SidebarSectionView key={child.key} section={child} callbacks={callbacks} />
  ));
  if (testID === undefined) return children;
  return (
    <View testID={testID} style={styles.sectionsListContainer}>
      {children}
    </View>
  );
}

function DraggableSectionsBlock({
  items,
  order,
  testID,
  callbacks,
}: {
  items: readonly SidebarSection[];
  order: SectionOrder;
  testID?: string;
  callbacks: SidebarSectionCallbacks;
}) {
  const { onReorderSections, parentGestureRef, dragGestureHostActive } = callbacks;

  const renderSection = useCallback(
    ({ item, drag, isActive, dragHandleProps }: DraggableRenderItemInfo<SidebarSection>) => (
      <SidebarSectionView
        section={item}
        callbacks={callbacks}
        drag={drag}
        isDragging={isActive}
        dragHandleProps={dragHandleProps}
      />
    ),
    [callbacks],
  );

  const handleReorderKeys = useCallback(
    (keys: string[]) => {
      onReorderSections(order, keys);
    },
    [onReorderSections, order],
  );

  return (
    <SidebarDragSequence
      items={items}
      keyExtractor={sectionKeyExtractor}
      renderItem={renderSection}
      onReorderKeys={handleReorderKeys}
      testID={testID}
      containerStyle={styles.sectionsListContainer}
      extraData={callbacks}
      parentGestureRef={parentGestureRef}
      dragGestureHostActive={dragGestureHostActive}
    />
  );
}

function NewWorkspaceGhostRow({
  target,
  onBeforeCreateNavigate,
}: {
  target: Extract<CreateTarget, { kind: "inProject" }>;
  onBeforeCreateNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const stores = useSidebarModelStores();
  const handlePress = useCallback(() => {
    onBeforeCreateNavigate?.();
    const host = resolveProjectCreateHost(target, stores.selectionStore.getRawServerId());
    router.navigate(
      buildNewWorkspaceRoute({
        serverId: host.serverId,
        sourceDirectory: host.iconWorkingDir,
        displayName: target.displayName,
        projectId: host.projectId,
      }) as Href,
    );
  }, [onBeforeCreateNavigate, stores, target]);

  return (
    <SidebarGroupLink
      label={t("sidebar.workspace.actions.newWorkspace")}
      icon={Plus}
      accessibilityLabel={t("sidebar.workspace.actions.createWorkspaceFor", {
        projectName: target.displayName,
      })}
      onPress={handlePress}
      testID={target.ghostTestID}
    />
  );
}

const styles = StyleSheet.create({
  sectionsListContainer: {
    width: "100%",
  },
  nested: (depth: number) => ({ marginLeft: depth * 12 }),
});
