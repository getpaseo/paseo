import type { TerminalCell } from "@getpaseo/protocol/messages";
import { luminanceContrastRatio, relativeLuminanceRgb } from "@/utils/color";
import { PASEO_TERMINAL_STYLE_FLAGS } from "../../../modules/paseo-terminal/contract";
import type { TerminalTheme } from "../../components/terminal-emulator-contract";
import { resolveTerminalThemeColors } from "../terminal-colors";

const CUBE_LEVELS = [0, 0x5f, 0x87, 0xaf, 0xd7, 0xff] as const;
const DEFAULT_COLOR_MODE = 0;
const ANSI_COLOR_MODE = 1;
const INDEXED_COLOR_MODE = 2;
const RGB_COLOR_MODE = 3;
const OPAQUE_BLACK = 0xff000000;
const DIM_ALPHA = 0.65;
/** Minimum WCAG AA foreground-to-background contrast ratio for terminal text. */
const TERMINAL_MINIMUM_CONTRAST_RATIO = 4.5;
const MAX_CONTRAST_CACHE_ENTRIES = 4096;

/** Colors are unsigned ARGB. A background of 0 is the terminal background. */
export interface ResolvedCellStyle {
  foreground: number;
  background: number;
  flags: number;
}

export interface TerminalCellStyleResolver {
  readonly backgroundColor: number;
  readonly cursorColor: number;
  resolve(cell: TerminalCell): ResolvedCellStyle;
}

export const NATIVE_TERMINAL_SELECTION_COLORS = {
  background: 0x472684ff,
} as const;

function build256Palette(ansi: readonly number[]): number[] {
  const palette = Array.from({ length: 256 }, (_, index) => ansi[index] ?? OPAQUE_BLACK);

  for (let red = 0; red < CUBE_LEVELS.length; red += 1) {
    for (let green = 0; green < CUBE_LEVELS.length; green += 1) {
      for (let blue = 0; blue < CUBE_LEVELS.length; blue += 1) {
        const index = 16 + red * 36 + green * 6 + blue;
        palette[index] = rgbColor(
          (CUBE_LEVELS[red] << 16) | (CUBE_LEVELS[green] << 8) | CUBE_LEVELS[blue],
        );
      }
    }
  }

  for (let index = 0; index < 24; index += 1) {
    const value = 8 + index * 10;
    palette[232 + index] = rgbColor((value << 16) | (value << 8) | value);
  }

  return palette;
}

function rgbColor(value: number): number {
  return (OPAQUE_BLACK | (value & 0xffffff)) >>> 0;
}

function withDimAlpha(color: number): number {
  const alpha = (color >>> 24) & 0xff;
  return (((Math.round(alpha * DIM_ALPHA) & 0xff) << 24) | (color & 0xffffff)) >>> 0;
}

/** Composites an opaque foreground at `DIM_ALPHA` over an opaque background. */
function compositeDimOver(bgArgb: number, fgArgb: number): number {
  const alpha = Math.round(255 * DIM_ALPHA) / 255;
  const blend = (bg: number, fg: number) => Math.round(bg + (fg - bg) * alpha);
  const red = blend((bgArgb >>> 16) & 0xff, (fgArgb >>> 16) & 0xff);
  const green = blend((bgArgb >>> 8) & 0xff, (fgArgb >>> 8) & 0xff);
  const blue = blend(bgArgb & 0xff, fgArgb & 0xff);
  return rgbColor((red << 16) | (green << 8) | blue);
}

function relativeLuminanceArgb(argb: number): number {
  return relativeLuminanceRgb((argb >>> 16) & 0xff, (argb >>> 8) & 0xff, argb & 0xff);
}

function reduceLuminance(bgL: number, fgArgb: number, ratio: number): number {
  let red = (fgArgb >>> 16) & 0xff;
  let green = (fgArgb >>> 8) & 0xff;
  let blue = fgArgb & 0xff;
  let cr = luminanceContrastRatio(relativeLuminanceRgb(red, green, blue), bgL);
  while (cr < ratio && (red > 0 || green > 0 || blue > 0)) {
    red -= Math.max(0, Math.ceil(red * 0.1));
    green -= Math.max(0, Math.ceil(green * 0.1));
    blue -= Math.max(0, Math.ceil(blue * 0.1));
    cr = luminanceContrastRatio(relativeLuminanceRgb(red, green, blue), bgL);
  }
  return rgbColor((red << 16) | (green << 8) | blue);
}

function increaseLuminance(bgL: number, fgArgb: number, ratio: number): number {
  let red = (fgArgb >>> 16) & 0xff;
  let green = (fgArgb >>> 8) & 0xff;
  let blue = fgArgb & 0xff;
  let cr = luminanceContrastRatio(relativeLuminanceRgb(red, green, blue), bgL);
  while (cr < ratio && (red < 0xff || green < 0xff || blue < 0xff)) {
    red = Math.min(0xff, red + Math.ceil((255 - red) * 0.1));
    green = Math.min(0xff, green + Math.ceil((255 - green) * 0.1));
    blue = Math.min(0xff, blue + Math.ceil((255 - blue) * 0.1));
    cr = luminanceContrastRatio(relativeLuminanceRgb(red, green, blue), bgL);
  }
  return rgbColor((red << 16) | (green << 8) | blue);
}

/**
 * Steps foreground luminance darker or lighter until it meets `ratio` against `bgArgb`, matching
 * xterm.js's `ensureContrastRatio`. Returns `null` when contrast is already sufficient.
 */
function ensureContrastRatio(bgArgb: number, fgArgb: number, ratio: number): number | null {
  const bgL = relativeLuminanceArgb(bgArgb);
  const fgL = relativeLuminanceArgb(fgArgb);
  if (luminanceContrastRatio(bgL, fgL) >= ratio) {
    return null;
  }

  const preferDarker = fgL < bgL;
  let primary: number;
  if (preferDarker) {
    primary = reduceLuminance(bgL, fgArgb, ratio);
  } else {
    primary = increaseLuminance(bgL, fgArgb, ratio);
  }
  const primaryRatio = luminanceContrastRatio(bgL, relativeLuminanceArgb(primary));
  if (primaryRatio >= ratio) {
    return primary;
  }

  let fallback: number;
  if (preferDarker) {
    fallback = increaseLuminance(bgL, fgArgb, ratio);
  } else {
    fallback = reduceLuminance(bgL, fgArgb, ratio);
  }
  const fallbackRatio = luminanceContrastRatio(bgL, relativeLuminanceArgb(fallback));
  return primaryRatio > fallbackRatio ? primary : fallback;
}

/**
 * Powerline and box-drawing/block glyphs act like background shapes and keep exact palette colors,
 * matching xterm.js's `treatGlyphAsBackgroundColor`.
 */
function isContrastExcludedGlyph(text: string): boolean {
  if (!text) return false;
  const codePoint = text.codePointAt(0);
  if (codePoint === undefined) return false;
  const singleCodePoint = codePoint > 0xffff ? text.length === 2 : text.length === 1;
  if (!singleCodePoint) return false;
  return (
    (codePoint >= 0x2500 && codePoint <= 0x259f) || (codePoint >= 0xe0a4 && codePoint <= 0xe0d6)
  );
}

function resolveColor(input: {
  value: number | undefined;
  mode: number | undefined;
  fallback: number;
  palette: number[];
}): number {
  const mode = input.mode ?? DEFAULT_COLOR_MODE;
  const value = input.value ?? 0;

  if (mode === ANSI_COLOR_MODE || mode === INDEXED_COLOR_MODE) {
    return input.palette[value] ?? input.fallback;
  }
  if (mode === RGB_COLOR_MODE) {
    return rgbColor(value);
  }
  return input.fallback;
}

function cellFlags(cell: TerminalCell): number {
  let flags = 0;
  if (cell.bold) flags |= PASEO_TERMINAL_STYLE_FLAGS.bold;
  if (cell.italic) flags |= PASEO_TERMINAL_STYLE_FLAGS.italic;
  if (cell.underline) flags |= PASEO_TERMINAL_STYLE_FLAGS.underline;
  if (cell.strikethrough) flags |= PASEO_TERMINAL_STYLE_FLAGS.strikethrough;
  if (cell.dim) flags |= PASEO_TERMINAL_STYLE_FLAGS.dim;
  return flags;
}

export function createTerminalCellStyleResolver(theme: TerminalTheme): TerminalCellStyleResolver {
  const colors = resolveTerminalThemeColors(theme);
  const palette = build256Palette(colors.ansi);
  const { foreground: foregroundColor, background: backgroundColor, cursor: cursorColor } = colors;
  const contrastCache = new Map<number, number | null>();
  const halfContrastCache = new Map<number, number | null>();

  function adjustedForeground(bg: number, fg: number, dim: boolean): number | null {
    const cache = dim ? halfContrastCache : contrastCache;
    const key = (bg & 0xffffff) * 0x1000000 + (fg & 0xffffff);
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let candidate = fg;
    let ratio = TERMINAL_MINIMUM_CONTRAST_RATIO;
    if (dim) {
      candidate = compositeDimOver(bg, fg);
      ratio = TERMINAL_MINIMUM_CONTRAST_RATIO / 2;
    }
    const adjusted = ensureContrastRatio(bg, candidate, ratio);
    if (cache.size >= MAX_CONTRAST_CACHE_ENTRIES) {
      cache.clear();
    }
    cache.set(key, adjusted);
    return adjusted;
  }

  return {
    backgroundColor,
    cursorColor,
    resolve(cell: TerminalCell): ResolvedCellStyle {
      const foreground = resolveColor({
        value: cell.fg,
        mode: cell.fgMode,
        fallback: foregroundColor,
        palette,
      });
      const background = resolveColor({
        value: cell.bg,
        mode: cell.bgMode,
        fallback: backgroundColor,
        palette,
      });
      const resolvedForeground = cell.inverse ? background : foreground;
      const resolvedBackground = cell.inverse ? foreground : background;
      const flags = cellFlags(cell);
      let finalForeground: number | null = null;
      if (!isContrastExcludedGlyph(cell.char)) {
        finalForeground = adjustedForeground(
          resolvedBackground,
          resolvedForeground,
          Boolean(cell.dim),
        );
      }
      if (finalForeground === null) {
        if (cell.dim) {
          finalForeground = withDimAlpha(resolvedForeground);
        } else {
          finalForeground = resolvedForeground;
        }
      }
      return {
        foreground: finalForeground,
        background: resolvedBackground === backgroundColor ? 0 : resolvedBackground,
        flags,
      };
    },
  };
}
