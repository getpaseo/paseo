import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { resolveMarkdownFileDirectory } from "@/components/markdown/image-source";
import {
  AssistantFileLinkResolverProvider,
  useAssistantFileLinkEnvironment,
} from "@/assistant-file-links";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useMemo, useState } from "react";
import { EditableMarkdown, type MarkdownEdit } from "@/components/markdown/editable";
import { useStableEvent } from "@/hooks/use-stable-event";
import type { MarkdownLineSeparator, MarkdownReadOnlyReason } from "@/rich-text";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { MarkdownPreviewSource } from "./document";

/** How the preview edits its file. Front matter stays as it is; the body is edited in place. */
export interface FileMarkdownEdit {
  lineSeparator: MarkdownLineSeparator;
  /** Replaces the file's whole source. */
  apply(source: string): void;
  save(): void;
  onReadOnlyChange(reason: MarkdownReadOnlyReason | null): void;
}

export function FileMarkdownPreview({
  source,
  filePath,
  workspaceRoot,
  client,
  serverId,
  edit,
}: {
  source: string;
  filePath: string;
  workspaceRoot?: string;
  client?: DaemonClient | null;
  serverId?: string;
  edit?: FileMarkdownEdit;
}) {
  const isCompact = useIsCompactFormFactor();
  const [previewSource] = useState(() => new MarkdownPreviewSource());
  const document = useMemo(() => previewSource.documentOf(source), [previewSource, source]);
  const environment = useAssistantFileLinkEnvironment();
  const relativePathBase = resolveMarkdownFileDirectory({ markdownPath: filePath, workspaceRoot });
  const occurrenceContext = useMemo(
    () => ({
      occurrenceKey: `file-preview:${serverId ?? "local"}:${workspaceRoot ?? ""}:${filePath}`,
      ephemeral: true,
    }),
    [filePath, serverId, workspaceRoot],
  );
  const applyBody = useStableEvent((body: string) => {
    if (!edit) return;
    edit.apply(previewSource.write({ body, lineSeparator: edit.lineSeparator }));
  });
  const bodyEdit = useMemo<MarkdownEdit | null>(() => {
    if (!edit) return null;
    return {
      lineSeparator: edit.lineSeparator,
      onChange: applyBody,
      onSave: edit.save,
      onReadOnlyChange: edit.onReadOnlyChange,
    };
  }, [applyBody, edit]);
  const readOnly = useMemo(
    () => (
      <MarkdownRenderer
        text={document.body}
        filePath={filePath}
        workspaceRoot={workspaceRoot}
        client={client}
        serverId={serverId}
      />
    ),
    [client, document.body, filePath, serverId, workspaceRoot],
  );

  return (
    <View
      style={[styles.outerGutter, isCompact ? styles.outerGutterCompact : styles.outerGutterWide]}
    >
      <View style={styles.readingFrame} testID="markdown-preview-frame">
        {document.frontMatter.length > 0 ? (
          <View style={styles.frontMatterTable} testID="markdown-front-matter">
            {document.frontMatter.map((row, index) => (
              <View
                key={row.key}
                style={[styles.frontMatterRow, index > 0 && styles.frontMatterRowBorder]}
              >
                <View style={styles.frontMatterKeyCell}>
                  <Text selectable style={styles.frontMatterKey}>
                    {row.key}
                  </Text>
                </View>
                <View style={styles.frontMatterValueCell}>
                  <Text selectable style={styles.frontMatterValue}>
                    {row.value}
                  </Text>
                </View>
              </View>
            ))}
          </View>
        ) : null}
        <AssistantFileLinkResolverProvider
          {...environment}
          relativePathBase={relativePathBase ?? undefined}
        >
          <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
            {bodyEdit && (
              <EditableMarkdown
                text={document.body}
                edit={bodyEdit}
                readOnly={readOnly}
                filePath={filePath}
                workspaceRoot={workspaceRoot}
                client={client}
                serverId={serverId}
              />
            )}
            {!bodyEdit && readOnly}
          </MarkdownOccurrenceContext.Provider>
        </AssistantFileLinkResolverProvider>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  outerGutter: {
    width: "100%",
    paddingVertical: theme.spacing[4],
  },
  outerGutterCompact: {
    paddingHorizontal: theme.spacing[3],
  },
  outerGutterWide: {
    paddingHorizontal: theme.spacing[4],
  },
  readingFrame: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  frontMatterTable: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
    marginBottom: theme.spacing[6],
  },
  frontMatterRow: {
    flexDirection: "row",
    alignItems: "stretch",
  },
  frontMatterRowBorder: {
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
  },
  frontMatterKeyCell: {
    flexBasis: "30%",
    maxWidth: 180,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface2,
  },
  frontMatterValueCell: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  frontMatterKey: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
  },
  frontMatterValue: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
  },
}));
