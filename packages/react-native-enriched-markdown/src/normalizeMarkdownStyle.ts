import { Platform } from 'react-native';
import type { MarkdownStyle } from './types/MarkdownStyle';
import type {
  BlockTextAlign,
  EmphasisFontStyle,
  LinkVariantEntryInternal,
  MarkdownStyleInternal,
} from './types/MarkdownStyleInternal';
import { isStyleEqual, normalizeColor, mergeSubStyle } from './styleUtils';
import {
  normalizeLinkVariantEntries,
  normalizeLinkPillStyle,
} from './linkVariantUtils';
import { resolveAdmonitionColors } from './admonitionDefaults';
import {
  DEFAULT_HEADING_FONT_WEIGHT,
  HEADING_DEFAULTS,
} from './headingDefaults';

const getSystemFont = (): string =>
  Platform.select({
    ios: 'System',
    android: 'sans-serif',
    web: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    default: 'sans-serif',
  })!;

const getMonospaceFont = (): string =>
  Platform.select({
    ios: 'Menlo',
    android: 'monospace',
    web: 'ui-monospace, "Cascadia Code", "Source Code Pro", Menlo, Consolas, "DejaVu Sans Mono", monospace',
    default: 'monospace',
  })!;

const defaultTextColor = normalizeColor('#1F2937')!;

const codeBlockTextColor = normalizeColor('#F3F4F6')!;

// GitHub-dark syntax palette (Primer prettylights), tuned for the dark code
// block background (#1F2937). It is the single source of truth for per-token
// code colors: native reads these resolved values and holds no default of its
// own. The three inheriting tokens resolve to the code block base color.
const DEFAULT_CODE_BLOCK_SYNTAX_COLORS = {
  keyword: normalizeColor('#FF7B72')!,
  comment: normalizeColor('#8B949E')!,
  string: normalizeColor('#A5D6FF')!,
  number: normalizeColor('#79C0FF')!,
  literal: normalizeColor('#79C0FF')!,
  function: normalizeColor('#D2A8FF')!,
  definition: normalizeColor('#D2A8FF')!,
  classColor: normalizeColor('#FFA657')!,
  type: normalizeColor('#FFA657')!,
  tag: normalizeColor('#7EE787')!,
  attribute: normalizeColor('#79C0FF')!,
  property: normalizeColor('#79C0FF')!,
  variable: codeBlockTextColor,
  operatorColor: codeBlockTextColor,
  punctuation: codeBlockTextColor,
  regexp: normalizeColor('#7EE787')!,
  escape: normalizeColor('#79C0FF')!,
  meta: normalizeColor('#79C0FF')!,
  heading: normalizeColor('#79C0FF')!,
  link: normalizeColor('#A5D6FF')!,
  diffAddition: normalizeColor('#7EE787')!,
  diffDeletion: normalizeColor('#FFA198')!,
};

const INHERIT_SYNTAX_TOKENS = new Set([
  'operatorColor',
  'punctuation',
  'variable',
]);

// `operator` and `class` are reserved words in the generated C++ structs, so the
// internal/native tokens are named `operatorColor` and `classColor`. Map the
// public keys onto them when reading user input.
const PUBLIC_SYNTAX_TOKEN_KEYS: Record<string, string> = {
  operatorColor: 'operator',
  classColor: 'class',
};

// Explicit type annotation needed: Object.freeze breaks contextual typing, so
// TypeScript widens literal 'auto' to `string` instead of `BlockTextAlign`.
const baseHeader: {
  fontFamily: string;
  fontWeight: string;
  marginTop: number;
  marginBottom: number;
  textAlign: BlockTextAlign;
} = {
  fontFamily: getSystemFont(),
  fontWeight: DEFAULT_HEADING_FONT_WEIGHT,
  marginTop: 0,
  marginBottom: 8,
  textAlign: 'auto',
};

const DEFAULT_NORMALIZED_STYLE = Object.freeze({
  paragraph: {
    fontSize: 16,
    fontFamily: getSystemFont(),
    fontWeight: '',
    color: defaultTextColor,
    lineHeight: Platform.select({ ios: 24, android: 26, default: 26 })!,
    marginTop: 0,
    marginBottom: 16,
    textAlign: 'auto' as BlockTextAlign,
  },
  h1: {
    ...baseHeader,
    fontSize: HEADING_DEFAULTS.h1.fontSize,
    color: normalizeColor(HEADING_DEFAULTS.h1.color)!,
    lineHeight: Platform.select({ ios: 36, android: 38, default: 38 })!,
  },
  h2: {
    ...baseHeader,
    fontSize: HEADING_DEFAULTS.h2.fontSize,
    color: normalizeColor(HEADING_DEFAULTS.h2.color)!,
    lineHeight: Platform.select({ ios: 30, android: 32, default: 32 })!,
  },
  h3: {
    ...baseHeader,
    fontSize: HEADING_DEFAULTS.h3.fontSize,
    color: normalizeColor(HEADING_DEFAULTS.h3.color)!,
    lineHeight: Platform.select({ ios: 26, android: 28, default: 28 })!,
  },
  h4: {
    ...baseHeader,
    fontSize: HEADING_DEFAULTS.h4.fontSize,
    color: normalizeColor(HEADING_DEFAULTS.h4.color)!,
    lineHeight: Platform.select({ ios: 24, android: 26, default: 26 })!,
  },
  h5: {
    ...baseHeader,
    fontSize: HEADING_DEFAULTS.h5.fontSize,
    color: normalizeColor(HEADING_DEFAULTS.h5.color)!,
    lineHeight: Platform.select({ ios: 22, android: 24, default: 24 })!,
  },
  h6: {
    ...baseHeader,
    fontSize: HEADING_DEFAULTS.h6.fontSize,
    color: normalizeColor(HEADING_DEFAULTS.h6.color)!,
    lineHeight: Platform.select({ ios: 20, android: 22, default: 22 })!,
  },
  blockquote: {
    fontSize: 16,
    fontFamily: getSystemFont(),
    fontWeight: '',
    color: normalizeColor('#4B5563')!,
    lineHeight: Platform.select({ ios: 24, android: 26, default: 26 })!,
    marginTop: 0,
    marginBottom: 16,
    borderColor: normalizeColor('#D1D5DB')!,
    borderWidth: 3,
    gapWidth: 16,
    backgroundColor: normalizeColor('#F9FAFB')!,
    borderRadius: 0,
    padding: 0,
    admonitions: resolveAdmonitionColors(undefined),
  },
  list: {
    fontSize: 16,
    fontFamily: getSystemFont(),
    fontWeight: '',
    color: defaultTextColor,
    lineHeight: Platform.select({ ios: 22, android: 26, default: 26 })!,
    marginTop: 0,
    marginBottom: 16,
    bulletColor: normalizeColor('#6B7280')!,
    bulletSize: 6,
    markerMinWidth: 0,
    markerColor: normalizeColor('#6B7280')!,
    markerFontWeight: '500',
    gapWidth: 12,
    marginLeft: 24,
    itemSpacing: 0,
  },
  codeBlock: {
    fontSize: 14,
    fontFamily: getMonospaceFont(),
    fontWeight: '',
    color: codeBlockTextColor,
    lineHeight: Platform.select({ ios: 20, android: 22, default: 22 })!,
    marginTop: 0,
    marginBottom: 16,
    backgroundColor: normalizeColor('#1F2937')!,
    borderColor: normalizeColor('#374151')!,
    borderRadius: 8,
    borderWidth: 1,
    padding: 16,
    syntaxColors: { ...DEFAULT_CODE_BLOCK_SYNTAX_COLORS },
  },
  link: {
    fontFamily: '',
    color: normalizeColor('#2563EB')!,
    underline: true,
    backgroundColor: normalizeColor('transparent')!,
  },
  linkVariants: [],
  strong: { fontFamily: '', fontWeight: 'bold', color: undefined },
  em: {
    fontFamily: '',
    fontStyle: 'italic' as EmphasisFontStyle,
    color: undefined,
  },
  strikethrough: { color: normalizeColor('#9CA3AF')! },
  underline: { color: defaultTextColor },
  code: {
    // Native uses '' (inherit); web needs an explicit monospace stack so inline
    // code doesn't fall back to the browser's default proportional font.
    fontFamily: Platform.select({ web: getMonospaceFont(), default: '' })!,
    fontSize: 0,
    fontScale: 1,
    color: normalizeColor('#E01E5A')!,
    backgroundColor: normalizeColor('#FDF2F4')!,
    borderColor: normalizeColor('#F8D7DA')!,
  },
  image: {
    height: 200,
    maxHeight: 0,
    aspectRatio: 0,
    resizeMode: '' as const,
    borderRadius: 8,
    marginTop: 0,
    marginBottom: 16,
  },
  video: {
    marginTop: 0,
    marginBottom: 16,
    borderRadius: 8,
    aspectRatio: 16 / 9,
    backgroundColor: normalizeColor('#000000')!,
  },
  inlineImage: { size: 20 },
  thematicBreak: {
    color: normalizeColor('#E5E7EB')!,
    height: 1,
    marginTop: 24,
    marginBottom: 24,
  },
  table: {
    fontSize: 14,
    fontFamily: getSystemFont(),
    fontWeight: '',
    color: defaultTextColor,
    marginTop: 0,
    marginBottom: 16,
    lineHeight: Platform.select({ ios: 20, android: 22, default: 22 })!,
    headerFontFamily: '',
    headerBackgroundColor: normalizeColor('#F3F4F6')!,
    headerTextColor: normalizeColor('#111827')!,
    rowEvenBackgroundColor: normalizeColor('#FFFFFF')!,
    rowOddBackgroundColor: normalizeColor('#F9FAFB')!,
    borderColor: normalizeColor('#E5E7EB')!,
    borderWidth: 1,
    borderRadius: 6,
    cellPaddingHorizontal: 12,
    cellPaddingVertical: 8,
    horizontalOverflow: 0,
    align: '' as const,
  },
  math: {
    fontSize: 20,
    color: defaultTextColor,
    backgroundColor: normalizeColor('#F3F4F6')!,
    padding: 12,
    marginTop: 0,
    marginBottom: 16,
    textAlign: 'center' as BlockTextAlign,
  },
  inlineMath: { color: defaultTextColor },
  taskList: {
    checkedColor: Platform.select({
      ios: normalizeColor('#007AFF')!,
      android: normalizeColor('#2196F3')!,
      default: normalizeColor('#007AFF')!,
    })!,
    borderColor: normalizeColor('#9E9E9E')!,
    checkboxSize: 14,
    checkboxBorderRadius: 3,
    checkmarkColor: normalizeColor('#FFFFFF')!,
    checkedTextColor: normalizeColor('#000000')!,
    checkedStrikethrough: false,
  },
  spoiler: {
    color: normalizeColor('#374151')!,
    particles: { density: 8, speed: 20 },
    solid: { borderRadius: 4 },
  },
  superscript: {
    fontScale: Platform.select({ android: 0.65, default: 0.75 }),
    baselineOffsetScale: 0.35,
  },
  subscript: {
    fontScale: Platform.select({ android: 0.65, default: 0.75 }),
    baselineOffsetScale: 0.2,
  },
  highlight: {
    color: defaultTextColor,
    backgroundColor: normalizeColor('#FEF08A')!,
  },
}) as MarkdownStyleInternal;

const refCache = new WeakMap<MarkdownStyle, MarkdownStyleInternal>();
const structuralCache: {
  style: MarkdownStyle;
  result: MarkdownStyleInternal;
}[] = [];
const LRU_MAX = 8;

const styleReferenceKeys = Object.keys(DEFAULT_NORMALIZED_STYLE);

export const normalizeMarkdownStyle = (
  style: MarkdownStyle
): MarkdownStyleInternal => {
  if (!style || Object.keys(style).length === 0)
    return DEFAULT_NORMALIZED_STYLE;

  const refHit = refCache.get(style);
  if (refHit) return refHit;

  const structIdx = structuralCache.findIndex((e) =>
    isStyleEqual(e.style, style, styleReferenceKeys)
  );
  if (structIdx !== -1) {
    const entry = structuralCache.splice(structIdx, 1)[0]!;
    structuralCache.unshift(entry);
    refCache.set(style, entry.result);
    return entry.result;
  }

  const result: Record<string, unknown> = {};
  (
    Object.keys(DEFAULT_NORMALIZED_STYLE) as (keyof MarkdownStyleInternal)[]
  ).forEach((key) => {
    if (Array.isArray(DEFAULT_NORMALIZED_STYLE[key])) return;
    const userValue = style[key] as unknown as
      | Record<string, unknown>
      | undefined;
    result[key] = mergeSubStyle(
      DEFAULT_NORMALIZED_STYLE[key] as unknown as Record<string, unknown>,
      userValue as Record<string, unknown> | undefined
    );
  });

  // Normalize variants longest-pattern-first so specific patterns win.
  const transparent = normalizeColor('transparent')!;
  const linkBase = result.link as MarkdownStyleInternal['link'];
  result.linkVariants = normalizeLinkVariantEntries(style.linkVariants).map(
    ([pattern, override]): LinkVariantEntryInternal => {
      const pill = normalizeLinkPillStyle(override);
      return {
        pattern,
        pill: {
          ...pill,
          iconTintColor: normalizeColor(pill.iconTintColor) as
            | string
            | undefined,
          borderColor: (normalizeColor(pill.borderColor) ??
            transparent) as string,
        },
        fontFamily: override.fontFamily ?? linkBase.fontFamily,
        color: ((override.color ? normalizeColor(override.color) : null) ??
          linkBase.color) as string,
        underline: override.underline ?? linkBase.underline,
        backgroundColor: (override.backgroundColor
          ? (normalizeColor(override.backgroundColor) ?? transparent)
          : transparent) as string,
      };
    }
  );

  if (style.taskList?.checkboxSize === undefined) {
    const listSize = (result.list as { fontSize: number }).fontSize;
    (result.taskList as { checkboxSize: number }).checkboxSize = Math.round(
      listSize * 0.9
    );
  }

  // maxHeight/aspectRatio sizing is resize-mode driven; default to 'cover'.
  const image = result.image as MarkdownStyleInternal['image'];
  if (!image.resizeMode && (image.maxHeight > 0 || image.aspectRatio > 0)) {
    (result.image as { resizeMode: string }).resizeMode = 'cover';
  }

  if (!style.highlight?.color) {
    const paragraphColor = (
      result.paragraph as MarkdownStyleInternal['paragraph']
    ).color;
    (result.highlight as MarkdownStyleInternal['highlight']).color =
      paragraphColor;
  }

  // Admonition colors are nested two levels deep (blockquote.admonitions.<type>),
  // deeper than mergeSubStyle merges, so resolve the full per-type palette here.
  (result.blockquote as MarkdownStyleInternal['blockquote']).admonitions =
    resolveAdmonitionColors(
      style.blockquote?.admonitions
    ) as MarkdownStyleInternal['blockquote']['admonitions'];

  const codeBlock = result.codeBlock as MarkdownStyleInternal['codeBlock'];
  const userSyntaxColors = style.codeBlock?.syntaxColors as
    | Record<string, unknown>
    | undefined;
  const resolvedSyntaxColors: Record<string, unknown> = {};
  for (const token in DEFAULT_CODE_BLOCK_SYNTAX_COLORS) {
    const publicKey = PUBLIC_SYNTAX_TOKEN_KEYS[token] ?? token;
    const userValue = userSyntaxColors?.[publicKey];
    if (typeof userValue === 'string') {
      resolvedSyntaxColors[token] =
        normalizeColor(userValue) ??
        DEFAULT_CODE_BLOCK_SYNTAX_COLORS[
          token as keyof typeof DEFAULT_CODE_BLOCK_SYNTAX_COLORS
        ];
    } else if (INHERIT_SYNTAX_TOKENS.has(token)) {
      resolvedSyntaxColors[token] = codeBlock.color;
    } else {
      resolvedSyntaxColors[token] =
        DEFAULT_CODE_BLOCK_SYNTAX_COLORS[
          token as keyof typeof DEFAULT_CODE_BLOCK_SYNTAX_COLORS
        ];
    }
  }
  (codeBlock as unknown as Record<string, unknown>).syntaxColors =
    resolvedSyntaxColors;

  const finalResult = Object.freeze(result) as unknown as MarkdownStyleInternal;
  refCache.set(style, finalResult);
  structuralCache.unshift({ style, result: finalResult });
  if (structuralCache.length > LRU_MAX) structuralCache.pop();

  return finalResult;
};
