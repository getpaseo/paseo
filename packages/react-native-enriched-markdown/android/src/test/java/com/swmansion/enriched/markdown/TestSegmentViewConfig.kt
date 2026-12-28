package com.swmansion.enriched.markdown

import android.content.Context
import com.swmansion.enriched.markdown.accessibility.AccessibilityLabels
import com.swmansion.enriched.markdown.segments.DynamicBlockProps
import com.swmansion.enriched.markdown.segments.SegmentViewConfig
import com.swmansion.enriched.markdown.styles.StyleConfig
import com.swmansion.enriched.markdown.utils.text.view.SelectionMenuConfig

internal fun testSegmentViewConfig(
  context: Context,
  style: StyleConfig,
  dynamicProps: DynamicBlockProps = DynamicBlockProps(),
): SegmentViewConfig =
  SegmentViewConfig(
    context = context,
    style = style,
    allowFontScaling = false,
    maxFontSizeMultiplier = 1f,
    accessibilityLabels = AccessibilityLabels(),
    selectionMenuConfig = SelectionMenuConfig(),
    textBreakStrategy = "simple",
    selectable = true,
    selectionColor = null,
    selectionHandleColor = null,
    contextMenuItemTexts = emptyList(),
    dynamicProps = dynamicProps,
    onLinkPress = null,
    onLinkLongPress = null,
    onTaskListItemPress = null,
    onContextMenuItemPress = null,
  )
