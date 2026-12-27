import type { SymbolViewProps } from "expo-symbols";
import { useMemo, type ComponentType } from "react";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import type { IconGlyphProps } from "./icon-glyph";
import { nativeSymbol } from "./registry";
import { SYMBOL_SCALE, SYMBOL_WEIGHT, symbolFrame, type IconSymbol } from "./symbol-optics";

export type SymbolViewAdapterProps = Pick<
  SymbolViewProps,
  "size" | "weight" | "scale" | "resizeMode" | "tintColor" | "style"
> & { name: IconSymbol };

function SymbolImage({
  SymbolView,
  symbol,
  size,
  color,
}: {
  SymbolView: ComponentType<SymbolViewAdapterProps>;
  symbol: IconSymbol;
  size: number;
  color: string;
}) {
  const frame = symbolFrame(symbol, size);
  const style = useMemo(() => inlineUnistylesStyle({ margin: frame.margin }), [frame.margin]);
  return (
    <SymbolView
      name={symbol}
      size={frame.size}
      weight={SYMBOL_WEIGHT}
      scale={SYMBOL_SCALE}
      // Not the native default: left out, the symbol stretches to its frame.
      resizeMode="scaleAspectFit"
      tintColor={color}
      style={style}
    />
  );
}

/** Builds the iOS glyph over an injected `SymbolView`, so tests render it without the module. */
export function createSymbolGlyph({
  SymbolView,
  iosVersion,
}: {
  SymbolView: ComponentType<SymbolViewAdapterProps>;
  iosVersion: string;
}) {
  return function SymbolGlyph({ spec, size, color }: IconGlyphProps) {
    const symbol = nativeSymbol(spec, iosVersion);
    if (symbol === null) return <spec.lucide size={size} color={color} />;
    return <SymbolImage SymbolView={SymbolView} symbol={symbol} size={size} color={color} />;
  };
}
