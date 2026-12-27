import { useMemo } from "react";
import { withUnistyles } from "react-native-unistyles";
import { IconGlyph } from "./internal/icon-glyph";
import { useIconInkProps, type IconInkOptions } from "./internal/ink";
import { ICONS, type IconComponent, type IconName } from "./internal/registry";

const ThemedIconGlyph = withUnistyles(IconGlyph);

export type IconProps = IconInkOptions &
  (
    | { name: IconName; glyph?: undefined }
    /** An icon the app has no name for, such as a plugin's. It is drawn as is everywhere. */
    | { name?: undefined; glyph: IconComponent }
  );

/**
 * A chrome icon: an SF Symbol on iOS, Lucide elsewhere. The chrome around it sets its size and
 * tone, so `<Icon name="settings" />` is right in a header, a pill or a capsule.
 */
export function Icon({ name, glyph, ...ink }: IconProps) {
  const spec = useMemo(() => (name ? ICONS[name] : { lucide: glyph }), [name, glyph]);
  return <ThemedIconGlyph spec={spec} uniProps={useIconInkProps(ink)} />;
}
