import { memo, useCallback, type MutableRefObject } from "react";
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
  SidebarOfflineEmptyState,
  SidebarProjectEmptyState,
} from "@/components/sidebar/empty-states";
import { SidebarAgentListSkeleton } from "@/components/sidebar-agent-list-skeleton";
import { sidebarGroupStyles } from "@/components/sidebar/sidebar-group-header";
import { SidebarGroupLink, SidebarShowMoreLink } from "@/components/sidebar/sidebar-group-link";
import { useSidebarGroupReveal } from "@/components/sidebar/sidebar-list-scroll";
import { SidebarSectionBody } from "@/components/sidebar/sidebar-section-header";
import type { ToggleSidebarWorkspacePin } from "@/hooks/use-sidebar-workspace-pin";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { SidebarDragSequence } from "./sidebar-drag-sequence";
import { SidebarHeader } from "./sidebar-header";
import { SidebarWorkspaceRow } from "./sidebar-workspace-row";
import type {
  Block,
  CreateTarget,
  Fold,
  RowOrder,
  SectionOrder,
  SidebarRowModel,
  SidebarSection,
} from "./types";

const rowKeyExtractor = (row: SidebarRowModel) => row.key;
const sectionKeyExtractor = (section: SidebarSection) => section.orderKey ?? section.key;

export interface SidebarSectionCallbacks {
  onToggleFold: (fold: Fold) => void;
  onToggleMore: (expandKey: string) => void;
  onReorderRows: (order: RowOrder, reorderedVisibleKeys: string[]) => void;
  onReorderSections: (order: SectionOrder, reorderedVisibleKeys: string[]) => void;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  onBeforeCreateNavigate?: () => void;
  onAddProject?: () => void;
  onImportSession?: () => void;
  onManageHosts?: () => void;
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
 * Switches solely on content shape (`rows | sections | empty | create`) and declared capabilities
 * (`layout`, `header`, `leading`, `more`, `order`).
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
  section,
  onToggleMore,
}: {
  section: SidebarSection;
  onToggleMore: (expandKey: string) => void;
}) {
  const { expandKey, more } = section;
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
  const hasContent = section.leading !== null || section.body.length > 0 || section.more !== null;
  const bodyNodes = (
    <>
      {section.leading ? (
        <SidebarWorkspaceRow
          row={section.leading}
          onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
        />
      ) : null}
      {section.body.map((block, index) => (
        <SectionBlockView key={blockKey(block, index)} block={block} callbacks={callbacks} />
      ))}
      <SectionMoreLink section={section} onToggleMore={callbacks.onToggleMore} />
    </>
  );

  let wrappedBody = null;
  if (hasContent) {
    wrappedBody = section.bodySpacing ? (
      <SidebarSectionBody first={section.bodySpacing.first} last={section.bodySpacing.last}>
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

  const singlePlainRowsBlock =
    section.body.length === 1 && section.body[0]?.kind === "rows" && section.body[0].order === null
      ? section.body[0]
      : null;

  let content = null;
  if (section.body.length === 0) {
    content = (
      <>
        {section.leading ? (
          <View testID={section.leadingListTestID}>
            <SidebarWorkspaceRow
              row={section.leading}
              onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
            />
          </View>
        ) : null}
        <SectionMoreLink section={section} onToggleMore={callbacks.onToggleMore} />
      </>
    );
  } else if (singlePlainRowsBlock) {
    content = (
      <View testID={singlePlainRowsBlock.testID}>
        {section.leading ? (
          <SidebarWorkspaceRow
            row={section.leading}
            onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
          />
        ) : null}
        {singlePlainRowsBlock.items.map((row) => (
          <SidebarWorkspaceRow
            key={row.key}
            row={row}
            onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
          />
        ))}
        <SectionMoreLink section={section} onToggleMore={callbacks.onToggleMore} />
      </View>
    );
  } else {
    content = (
      <>
        {section.leading ? (
          <SidebarWorkspaceRow
            row={section.leading}
            onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
          />
        ) : null}
        {section.body.map((block, index) => (
          <SectionBlockView key={blockKey(block, index)} block={block} callbacks={callbacks} />
        ))}
        <SectionMoreLink section={section} onToggleMore={callbacks.onToggleMore} />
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
      style={sidebarGroupStyles.block}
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
    case "rows":
      return `rows:${block.testID}`;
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
    case "rows":
      if (block.order !== null) {
        return (
          <DraggableRowsBlock
            items={block.items}
            order={block.order}
            testID={block.testID}
            callbacks={callbacks}
          />
        );
      }
      return (
        <View testID={block.testID}>
          {block.items.map((row) => (
            <SidebarWorkspaceRow
              key={row.key}
              row={row}
              onToggleWorkspacePin={callbacks.onToggleWorkspacePin}
            />
          ))}
        </View>
      );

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
        <>
          {block.items.map((child) => (
            <SidebarSectionView key={child.key} section={child} callbacks={callbacks} />
          ))}
        </>
      );

    case "empty":
      if (block.view === "clearFilters") {
        return <SidebarFilterEmptyState />;
      }
      if (block.view === "loading") {
        return <SidebarAgentListSkeleton />;
      }
      if (block.view === "hostOffline") {
        return <SidebarOfflineEmptyState onManageHosts={callbacks.onManageHosts} />;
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
  items: readonly SidebarRowModel[];
  order: RowOrder;
  testID: string;
  callbacks: SidebarSectionCallbacks;
}) {
  const { onToggleWorkspacePin, onReorderRows, parentGestureRef, dragGestureHostActive } =
    callbacks;

  const renderRow = useCallback(
    ({ item, drag, isActive, dragHandleProps }: DraggableRenderItemInfo<SidebarRowModel>) => (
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
  const handlePress = useCallback(() => {
    onBeforeCreateNavigate?.();
    router.navigate(
      buildNewWorkspaceRoute({
        serverId: target.host.serverId,
        sourceDirectory: target.host.iconWorkingDir,
        displayName: target.displayName,
        projectId: target.host.projectId,
      }) as Href,
    );
  }, [onBeforeCreateNavigate, target]);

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
});
