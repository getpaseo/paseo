import { forwardRef, useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { markdownCopyImageSourcesDataSet } from "@/assistant-selection-copy/markup";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { MARKDOWN_BLOCK_GAP } from "@/styles/density";
import { MARKDOWN_DOCUMENT_DATASET } from "./heading-link";

/** Stacks Markdown blocks rendered as separate views with the same gap the text puts between its blocks. */
export const MarkdownBlockStack = forwardRef<
  View,
  {
    imageSources?: Record<string, string>;
    documentRoot?: boolean;
    children: ReactNode;
  }
>(function MarkdownBlockStack({ imageSources, documentRoot, children }, ref) {
  const isCompact = useIsCompactFormFactor();
  const dataSet = useMemo(() => {
    const copyDataSet =
      isWeb && imageSources ? markdownCopyImageSourcesDataSet(imageSources) : undefined;
    const documentDataSet = documentRoot ? MARKDOWN_DOCUMENT_DATASET : undefined;
    if (copyDataSet && documentDataSet) {
      return { ...documentDataSet, ...copyDataSet };
    }
    return copyDataSet ?? documentDataSet;
  }, [documentRoot, imageSources]);
  return (
    <View ref={ref} style={isCompact ? styles.stackCompact : styles.stackWide} dataSet={dataSet}>
      {children}
    </View>
  );
});

const styles = StyleSheet.create({
  stackCompact: { gap: MARKDOWN_BLOCK_GAP.compact },
  stackWide: { gap: MARKDOWN_BLOCK_GAP.wide },
});
