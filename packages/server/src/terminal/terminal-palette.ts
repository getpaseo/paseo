import type { TerminalDefaultColors } from "@getpaseo/protocol/messages";

export interface RgbColor {
  readonly red: number;
  readonly green: number;
  readonly blue: number;
}

export type TerminalColorScheme = "dark" | "light";

export interface ResolvedTerminalPalette {
  readonly foreground: RgbColor;
  readonly background: RgbColor;
  readonly cursor: RgbColor;
  readonly colorScheme: TerminalColorScheme;
}

// Backdrop used only when compositing a translucent background color (OSC RGB replies cannot carry alpha).
const TRANSLUCENT_BACKGROUND_BACKDROP: RgbColor = { red: 0x0b, green: 0x0b, blue: 0x0b };

function parseHexColor(value: string | undefined): { color: RgbColor; alpha: number } | undefined {
  const hex = value?.trim().replace(/^#/, "").toLowerCase();
  if (!hex || ![3, 4, 6, 8].includes(hex.length) || !/^[0-9a-f]+$/.test(hex)) {
    return undefined;
  }

  const rgb =
    hex.length <= 4
      ? hex.slice(0, 3).replaceAll(/./g, (channel) => channel + channel)
      : hex.slice(0, 6);
  let alpha = 0xff;
  if (hex.length === 4) {
    alpha = Number.parseInt(hex[3]!.repeat(2), 16);
  } else if (hex.length === 8) {
    alpha = Number.parseInt(hex.slice(6), 16);
  }

  return {
    color: {
      red: Number.parseInt(rgb.slice(0, 2), 16),
      green: Number.parseInt(rgb.slice(2, 4), 16),
      blue: Number.parseInt(rgb.slice(4, 6), 16),
    },
    alpha,
  };
}

function compositeColor(
  foreground: { color: RgbColor; alpha: number },
  background: RgbColor,
): RgbColor {
  if (foreground.alpha === 0xff) {
    return foreground.color;
  }

  const opacity = foreground.alpha / 0xff;
  return {
    red: Math.round(background.red + (foreground.color.red - background.red) * opacity),
    green: Math.round(background.green + (foreground.color.green - background.green) * opacity),
    blue: Math.round(background.blue + (foreground.color.blue - background.blue) * opacity),
  };
}

function resolveColor(
  value: string | undefined,
  fallback: RgbColor,
  background: RgbColor,
): RgbColor {
  const parsed = parseHexColor(value);
  return parsed ? compositeColor(parsed, background) : fallback;
}

function deriveColorScheme(background: RgbColor): TerminalColorScheme {
  // Rec. 709 perceived luminance normalized to [0, 1].
  const luma =
    (0.2126 * background.red + 0.7152 * background.green + 0.0722 * background.blue) / 255;
  return luma >= 0.5 ? "light" : "dark";
}

function rgbEquals(left: RgbColor, right: RgbColor): boolean {
  return left.red === right.red && left.green === right.green && left.blue === right.blue;
}

export function resolveTerminalPalette(
  defaultColors?: TerminalDefaultColors,
): ResolvedTerminalPalette | undefined {
  if (!defaultColors) {
    return undefined;
  }
  const parsedBackground = parseHexColor(defaultColors.background);
  const parsedForeground = parseHexColor(defaultColors.foreground);
  if (!parsedBackground || !parsedForeground) {
    return undefined;
  }

  // OSC RGB responses cannot carry alpha. Blend foreground and cursor over the terminal
  // background; use a dark backdrop for a translucent background because the protocol does not
  // carry another compositing surface.
  const background = compositeColor(parsedBackground, TRANSLUCENT_BACKGROUND_BACKDROP);
  const foreground = compositeColor(parsedForeground, background);
  const cursor = resolveColor(
    defaultColors.cursor ?? defaultColors.foreground,
    foreground,
    background,
  );
  const colorScheme = deriveColorScheme(background);

  return {
    foreground,
    background,
    cursor,
    colorScheme,
  };
}

export function terminalPalettesEqual(
  left: ResolvedTerminalPalette | undefined,
  right: ResolvedTerminalPalette | undefined,
): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return (
    rgbEquals(left.foreground, right.foreground) &&
    rgbEquals(left.background, right.background) &&
    rgbEquals(left.cursor, right.cursor)
  );
}

export function formatColorSchemeReport(colorScheme: TerminalColorScheme): string {
  return colorScheme === "light" ? "\x1b[?997;2n" : "\x1b[?997;1n";
}

/**
 * The unsolicited report DEC mode 2031 owes a program when the palette's color scheme changes
 * (including the first known scheme after starting without a client palette), or undefined when
 * nothing is owed.
 */
export function formatColorSchemeChangeReport(input: {
  previous: ResolvedTerminalPalette | undefined;
  next: ResolvedTerminalPalette;
  reportingEnabled: boolean;
}): string | undefined {
  if (!input.reportingEnabled || input.next.colorScheme === input.previous?.colorScheme) {
    return undefined;
  }
  return formatColorSchemeReport(input.next.colorScheme);
}
