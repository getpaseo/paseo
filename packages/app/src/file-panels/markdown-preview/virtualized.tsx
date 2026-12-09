import { LegendList, type LegendListRenderItemProps } from "@legendapp/list/react-native";
import { useCallback } from "react";
import type { MarkdownPreviewChunk } from "./chunks";
import {
  MarkdownPreviewRow,
  estimateMarkdownChunkHeight,
  type VirtualizedMarkdownPreviewProps,
} from "./virtualized-shared";

const listStyle = { flex: 1, minHeight: 0 };
const keyExtractor = (chunk: MarkdownPreviewChunk) => chunk.key;
const getEstimatedItemSize = (chunk: MarkdownPreviewChunk) =>
  estimateMarkdownChunkHeight(chunk.text);

export function VirtualizedMarkdownPreview({
  chunks,
  onReady,
  filePath,
  workspaceRoot,
  client,
  serverId,
  frontMatter,
}: VirtualizedMarkdownPreviewProps) {
  const renderItem = useCallback(
    ({ item, index }: LegendListRenderItemProps<MarkdownPreviewChunk>) => (
      <MarkdownPreviewRow
        text={item.text}
        index={index}
        filePath={filePath}
        workspaceRoot={workspaceRoot}
        client={client}
        serverId={serverId}
        frontMatter={frontMatter}
      />
    ),
    [filePath, workspaceRoot, client, serverId, frontMatter],
  );
  return (
    <LegendList
      style={listStyle}
      data={chunks}
      keyExtractor={keyExtractor}
      renderItem={renderItem}
      getEstimatedItemSize={getEstimatedItemSize}
      onReady={onReady}
      recycleItems={false}
      maintainVisibleContentPosition
      showsVerticalScrollIndicator
    />
  );
}
