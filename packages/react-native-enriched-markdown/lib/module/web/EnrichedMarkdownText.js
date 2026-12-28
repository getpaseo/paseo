"use strict";

import { useState, useEffect, useMemo, useRef } from 'react';
import { normalizeMarkdownStyle } from "../normalizeMarkdownStyle.web.js";
import { zeroTrailingMargins, parseErrorFallbackStyle, buildStyles } from "./styles.js";
import { parseMarkdown, parseMarkdownSync } from "./parseMarkdown.js";
import { recognizeTextLinks } from "./recognizeTextLinks.js";
import { RenderNode, siblingKeys } from "./renderers/index.js";
import { hasMathNode, indexTaskItems, markInlineImages, trailingNodes } from "./utils.js";
import { getLoadedKaTeX, loadKaTeX } from "./katex.js";
import { ENRM_TEXT_CLASS, ENRM_SELECTION_BG_VAR } from "./globalStyles.js";
import { filterNativeOnlyProps } from "./nativeProps.js";
import { jsx as _jsx } from "react/jsx-runtime";
export const EnrichedMarkdownText = ({
  markdown,
  markdownStyle = {},
  md4cFlags = {},
  linkRecognition,
  renderers,
  onLinkPress,
  onLinkLongPress,
  onImagePress,
  onTaskListItemPress,
  onCodeBlockPress,
  enableTaskListItemToggle = true,
  allowTrailingMargin = false,
  containerStyle,
  selectable = true,
  dir,
  selectionColor,
  testID,
  ...rest
}) => {
  const normalizedStyle = useMemo(() => normalizeMarkdownStyle(markdownStyle), [markdownStyle]);
  const [parsed, setParsed] = useState(null);
  const [katex, setKatex] = useState(() => (md4cFlags.latexMath ?? true) ? getLoadedKaTeX() : null);
  const [parseError, setParseError] = useState(false);
  const {
    underline = false,
    latexMath = true,
    superscript = false,
    subscript = false,
    highlight = false,
    hardSoftBreaks = false,
    preserveBlankLines = false,
    admonitions = true
  } = md4cFlags;
  const activeKatex = latexMath ? katex ?? getLoadedKaTeX() : null;

  // A regex literal in JSX is a new object every render; re-parse only when its text changes.
  const linkRecognitionRef = useRef(linkRecognition);
  linkRecognitionRef.current = linkRecognition;
  const textLinkKey = linkRecognition?.text?.toString() ?? null;
  const inlineCodeLinkKey = linkRecognition?.inlineCode?.toString() ?? null;

  // Once WASM is ready, new/virtualized rows must have their text on the first
  // commit. An effect-only parse briefly measures an empty row and moves readers.
  const immediate = useMemo(() => {
    try {
      const result = parseMarkdownSync(markdown, {
        underline,
        latexMath,
        superscript,
        subscript,
        highlight,
        hardSoftBreaks,
        preserveBlankLines,
        admonitions
      });
      if (!result) return null;
      indexTaskItems(result);
      markInlineImages(result);
      return {
        markdown,
        ast: recognizeTextLinks(result, linkRecognitionRef.current?.text, linkRecognitionRef.current?.inlineCode)
      };
    } catch {
      return {
        markdown,
        ast: null
      };
    }
    // Regex keys track ref changes; parsed wakes this memo after WASM initialization.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markdown, underline, latexMath, superscript, subscript, highlight, hardSoftBreaks, preserveBlankLines, admonitions, textLinkKey, inlineCodeLinkKey, parsed]);
  useEffect(() => {
    if (immediate) {
      if (!latexMath || activeKatex || !immediate.ast || !hasMathNode(immediate.ast)) {
        return;
      }
      let cancelled = false;
      loadKaTeX().then(katexInstance => {
        if (!cancelled && katexInstance) {
          setKatex(katexInstance);
        }
      });
      return () => {
        cancelled = true;
      };
    }
    let cancelled = false;
    parseMarkdown(markdown, {
      underline,
      latexMath,
      superscript,
      subscript,
      highlight,
      hardSoftBreaks,
      preserveBlankLines,
      admonitions
    }).then(async result => {
      if (cancelled) return;
      indexTaskItems(result);
      markInlineImages(result);
      const needsKatex = latexMath && hasMathNode(result);
      const katexInstance = needsKatex ? getLoadedKaTeX() ?? (await loadKaTeX()) : getLoadedKaTeX();
      if (cancelled) return;
      setParseError(false);
      if (katexInstance) {
        setKatex(katexInstance);
      }
      setParsed({
        markdown,
        ast: recognizeTextLinks(result, linkRecognitionRef.current?.text, linkRecognitionRef.current?.inlineCode)
      });
    }).catch(error => {
      if (!cancelled) {
        if (__DEV__) {
          console.error('[EnrichedMarkdownText] Parse failed:', error);
        }
        setParseError(true);
        setParsed(null);
        setKatex(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [markdown, underline, latexMath, superscript, subscript, highlight, hardSoftBreaks, preserveBlankLines, admonitions, textLinkKey, inlineCodeLinkKey, immediate, activeKatex]);
  const callbacks = useMemo(() => ({
    onLinkPress,
    onLinkLongPress,
    onImagePress,
    onTaskListItemPress,
    onCodeBlockPress
  }), [onLinkPress, onLinkLongPress, onImagePress, onTaskListItemPress, onCodeBlockPress]);
  const capabilities = useMemo(() => ({
    katex: activeKatex,
    enableTaskListItemToggle,
    renderers
  }), [activeKatex, enableTaskListItemToggle, renderers]);
  const trailingStyle = useMemo(() => zeroTrailingMargins(normalizedStyle), [normalizedStyle]);
  const styles = useMemo(() => buildStyles(normalizedStyle), [normalizedStyle]);
  const trailingStyles = useMemo(() => buildStyles(trailingStyle), [trailingStyle]);
  const wrapperStyle = useMemo(() => ({
    display: 'flex',
    flexDirection: 'column',
    ...containerStyle,
    ...(selectable ? undefined : {
      userSelect: 'none'
    }),
    ...(selectionColor ? {
      [ENRM_SELECTION_BG_VAR]: selectionColor
    } : null)
  }), [containerStyle, selectable, selectionColor]);
  const domProps = filterNativeOnlyProps(rest);
  const visibleParsed = immediate ?? parsed;
  if (immediate ? immediate.ast === null : parseError) {
    return /*#__PURE__*/_jsx("div", {
      className: ENRM_TEXT_CLASS,
      style: wrapperStyle,
      dir: dir,
      "data-testid": testID,
      ...domProps,
      children: /*#__PURE__*/_jsx("pre", {
        style: parseErrorFallbackStyle,
        children: markdown
      })
    });
  }
  const children = visibleParsed?.ast?.children ?? [];
  const keys = siblingKeys(children);
  const trailing = {
    nodes: trailingNodes(children.at(-1)),
    style: allowTrailingMargin ? normalizedStyle : trailingStyle,
    styles: allowTrailingMargin ? styles : trailingStyles
  };
  return /*#__PURE__*/_jsx("div", {
    "aria-busy": visibleParsed?.markdown !== markdown,
    className: ENRM_TEXT_CLASS,
    style: wrapperStyle,
    dir: dir,
    "data-testid": testID,
    ...domProps,
    children: children.map((child, index) => /*#__PURE__*/_jsx(RenderNode, {
      node: child,
      style: normalizedStyle,
      styles: styles,
      trailing: trailing,
      callbacks: callbacks,
      capabilities: capabilities
    }, keys[index]))
  });
};
export default EnrichedMarkdownText;
//# sourceMappingURL=EnrichedMarkdownText.js.map
