import type { IconSpec } from "./registry";

export interface IconGlyphProps {
  spec: IconSpec;
  size: number;
  color: string;
}

export function IconGlyph({ spec, size, color }: IconGlyphProps) {
  return <spec.lucide size={size} color={color} />;
}
