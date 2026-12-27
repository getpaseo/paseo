import { useMemo } from "react";
import { withUnistyles } from "react-native-unistyles";
import { IconGlyph } from "./internal/icon-glyph";
import { useIconInkProps, type IconInkOptions } from "./internal/ink";
import { iconSpec, type IconName, type IconSource } from "./internal/registry";

const ThemedIconGlyph = withUnistyles(IconGlyph);

export type IconProps = IconInkOptions &
  (
    | { name: IconName; source?: undefined }
    /** For a wrapper that passes on whichever icon its own caller gave it. */
    | { name?: undefined; source: IconSource }
  );

/**
 * A chrome icon: an SF Symbol on iOS, Lucide elsewhere. The chrome around it sets its size and
 * tone, so `<Icon name="settings" />` is right in a header, a pill or a capsule.
 */
export function Icon({ name, source, ...ink }: IconProps) {
  const icon = source === undefined ? name : source;
  const spec = useMemo(() => iconSpec(icon), [icon]);
  return <ThemedIconGlyph spec={spec} uniProps={useIconInkProps(ink)} />;
}
