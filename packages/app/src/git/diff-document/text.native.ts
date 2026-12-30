import {
  Skia,
  listFontFamilies,
  matchFont,
  type SkFont,
  type SkParagraph,
} from "@shopify/react-native-skia";
import { fragmentTextForRange } from "./model";
import { codeTextColor } from "./palette";
import {
  createCachedAsciiTextMetrics,
  createChunkedAdvanceMeasurer,
  createChunkedWidthMeasurer,
  requiresShaping,
  type CachedAsciiTextMetrics,
} from "./text-measurement";
import type { DiffCell, DiffFragment, DiffPalette, TextMeasurer } from "./types";

const PARAGRAPH_WIDTH = 100_000;

type TextStyles = Map<string, ReturnType<typeof textStyle>>;

export interface NativeHeaderTextLayout {
  families: string[] | undefined;
  fontSize: number;
  statFontSize: number;
  palette: Pick<DiffPalette, "foreground" | "foregroundMuted" | "statusSuccess" | "statusDanger">;
}

export interface NativeShapedHeaderText {
  paragraph: SkParagraph;
  width: number;
  height: number;
}

export type NativeHeaderTextTone = keyof NativeHeaderTextLayout["palette"];

export function createNativeHeaderTextLayout(input: {
  configuredFamily: string;
  fontSize: number;
  statFontSize: number;
  palette: NativeHeaderTextLayout["palette"];
}): NativeHeaderTextLayout {
  const configured = input.configuredFamily
    .split(",")
    .map((family) => family.trim().replace(/^['"]|['"]$/g, ""))
    // These are React Native's platform-default UI sentinels, not custom faces.
    // Omitting the family lets Skia resolve the same platform system font.
    .filter((family) => family && family !== "normal" && family !== "system-ui");
  const families = configured.length > 0 ? [...new Set(configured)] : undefined;
  return {
    families,
    fontSize: input.fontSize,
    statFontSize: input.statFontSize,
    palette: input.palette,
  };
}

export function shapeNativeHeaderText(input: {
  layout: NativeHeaderTextLayout;
  text: string;
  size: "body" | "stat";
  tone: NativeHeaderTextTone;
  maximumWidth?: number;
}): NativeShapedHeaderText {
  const paragraph = Skia.ParagraphBuilder.Make({ maxLines: 1, ellipsis: "…" })
    .pushStyle({
      ...(input.layout.families ? { fontFamilies: input.layout.families } : {}),
      fontSize: input.size === "body" ? input.layout.fontSize : input.layout.statFontSize,
      color: Skia.Color(input.layout.palette[input.tone]),
    })
    .addText(input.text)
    .pop()
    .build();
  paragraph.layout(input.maximumWidth ?? PARAGRAPH_WIDTH);
  return {
    paragraph,
    width: paragraph.getLongestLine(),
    height: paragraph.getHeight(),
  };
}

/** Lays out code that the primary font cannot draw glyph by glyph. */
export interface NativeCodeText {
  font: SkFont;
  /** The shaped line, for the caller to paint and dispose of. Null when `font` can draw it. */
  shape(cell: DiffCell, fragment: DiffFragment): SkParagraph | null;
  dispose(): void;
}

export function createNativeCodeText(input: {
  configuredFamily: string;
  fontSize: number;
  lineHeight: number;
  palette: DiffPalette;
}): NativeCodeText {
  const families = nativeFontFamilies(input.configuredFamily);
  const font = primaryFont(families, input.fontSize);
  const asciiMetrics = createCachedAsciiTextMetrics({
    glyphIds: (text) => font.getGlyphIDs(text),
    measure: (text) => font.getTextWidth(text),
  });
  const textStyles: TextStyles = new Map();
  return {
    font,
    shape(cell, fragment) {
      if (!needsParagraph(fragment.text, asciiMetrics)) return null;
      return createFragmentParagraph({
        cell,
        fragment,
        families,
        fontSize: input.fontSize,
        lineHeight: input.lineHeight,
        palette: input.palette,
        textStyles,
      });
    },
    dispose: () => font.dispose(),
  };
}

export function createNativeTextMeasurer(input: {
  configuredFamily: string;
  fontSize: number;
}): TextMeasurer {
  const families = nativeFontFamilies(input.configuredFamily);
  const font = primaryFont(families, input.fontSize);
  const primary = {
    glyphIds: (text: string) => font.getGlyphIDs(text),
    measure: (text: string) => font.getTextWidth(text),
  };
  const asciiMetrics = createCachedAsciiTextMetrics(primary);
  const black = Skia.Color("black");
  const shapeParagraph = (text: string) =>
    createParagraph({
      text,
      families,
      fontSize: input.fontSize,
      lineHeight: Math.round(input.fontSize * 1.5),
      color: black,
    });
  return {
    measure(text) {
      if (!needsParagraph(text, asciiMetrics)) return asciiMetrics.measure(text);
      const paragraph = shapeParagraph(text);
      const width = paragraph.getLongestLine();
      paragraph.dispose();
      return width;
    },
    measureWidth: createChunkedWidthMeasurer((graphemes) => {
      const text = graphemes.join("");
      if (!needsParagraph(text, asciiMetrics)) return asciiMetrics.measureWidth(graphemes);
      const paragraph = shapeParagraph(text);
      const width = paragraphAdvance(paragraph, text.length);
      paragraph.dispose();
      return width;
    }),
    measureAdvances: createChunkedAdvanceMeasurer({
      requiresShaping: (text) => needsParagraph(text, asciiMetrics),
      measureAdditive: (graphemes) => asciiMetrics.measureAdvances(graphemes),
      measureShaped(graphemes) {
        const paragraph = shapeParagraph(graphemes.join(""));
        let end = 0;
        const advances = graphemes.map((grapheme) => {
          end += grapheme.length;
          return paragraphAdvance(paragraph, end);
        });
        paragraph.dispose();
        return advances;
      },
    }),
  };
}

function paragraphAdvance(paragraph: SkParagraph, end: number): number {
  return paragraph
    .getRectsForRange(0, end)
    .reduce((right, rectangle) => Math.max(right, rectangle.x + rectangle.width), 0);
}

function needsParagraph(text: string, asciiMetrics: CachedAsciiTextMetrics): boolean {
  return requiresShaping(text) || !asciiMetrics.hasEveryGlyph(text);
}

function createFragmentParagraph(input: {
  cell: DiffCell;
  fragment: DiffFragment;
  families: string[];
  fontSize: number;
  lineHeight: number;
  palette: DiffPalette;
  textStyles: TextStyles;
}): SkParagraph {
  const builder = Skia.ParagraphBuilder.Make(
    paragraphStyle(input.families, input.fontSize, input.lineHeight),
  );
  if (input.cell.tokens.length === 0 || input.cell.type === "header") {
    const color = codeTextColor(input.cell, input.palette);
    builder.pushStyle(retainedTextStyle(input, color)).addText(input.fragment.text).pop();
  } else {
    for (const run of input.cell.tokens) {
      const start = Math.max(input.fragment.start, run.start);
      const end = Math.min(input.fragment.end, run.end);
      if (end <= start) continue;
      builder
        .pushStyle(retainedTextStyle(input, run.color))
        .addText(fragmentTextForRange(input.fragment, start, end))
        .pop();
    }
  }
  const paragraph = builder.build();
  paragraph.layout(PARAGRAPH_WIDTH);
  return paragraph;
}

function createParagraph(input: {
  text: string;
  families: string[];
  fontSize: number;
  lineHeight: number;
  color: ReturnType<typeof Skia.Color>;
}): SkParagraph {
  const paragraph = Skia.ParagraphBuilder.Make(
    paragraphStyle(input.families, input.fontSize, input.lineHeight),
  )
    .pushStyle({
      fontFamilies: input.families,
      fontSize: input.fontSize,
      color: input.color,
    })
    .addText(input.text)
    .pop()
    .build();
  paragraph.layout(PARAGRAPH_WIDTH);
  return paragraph;
}

function paragraphStyle(families: string[], fontSize: number, lineHeight: number) {
  return {
    maxLines: 1,
    strutStyle: {
      strutEnabled: true,
      forceStrutHeight: true,
      fontFamilies: families,
      fontSize,
      heightMultiplier: lineHeight / fontSize,
      halfLeading: true,
    },
  };
}

function retainedTextStyle(
  input: { families: string[]; fontSize: number; textStyles: TextStyles },
  color: string,
) {
  let style = input.textStyles.get(color);
  if (!style) {
    style = textStyle(input.families, input.fontSize, color);
    input.textStyles.set(color, style);
  }
  return style;
}

function textStyle(families: string[], fontSize: number, color: string) {
  return { fontFamilies: families, fontSize, color: Skia.Color(color) };
}

function primaryFont(families: string[], size: number): SkFont {
  const available = new Set(listFontFamilies());
  const family = families.find((candidate) => available.has(candidate)) ?? "System";
  return matchFont({ fontFamily: family, fontSize: size });
}

export function nativeFontFamilies(configuredFamily: string): string[] {
  const configured = configuredFamily
    .split(",")
    .map((family) => family.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
  return [...new Set([...configured, "Menlo", "SF Mono", "monospace", "System"])];
}
