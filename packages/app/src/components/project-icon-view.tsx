import { useMemo } from "react";
import { type StyleProp, Text, type TextStyle, View } from "react-native";
import { ProjectIconImage } from "@/components/project-icon-image";
import { deriveIdentityColorName, identityColor } from "@/styles/identity-colors";
import { projectIconPlaceholderLabelFromDisplayName } from "@/utils/project-display-name";

const WHITE_TEXT = { color: "#ffffff" } as const;
const FALLBACK_LAYOUT = { alignItems: "center", justifyContent: "center" } as const;

/**
 * Corner radius of the *generated* project icon — the colored square with an initial — as a
 * fraction of the box, so it reads as the same shape at 16pt in the sidebar and 40pt in the edit
 * sheet. Fixed tokens did not give that: the radius scale is coarse at the bottom, so small icons
 * landed on 2pt and looked square while large ones were visibly rounder.
 *
 * This is ours to shape. A **user-uploaded icon is never rounded** — it is someone's mark, and
 * clipping its corners distorts branding we don't own. A square logo stays square, a round one is
 * already round.
 */
const RADIUS_RATIO = 0.25;

export function projectIconRadius(size: number): number {
  return Math.round(size * RADIUS_RATIO);
}

/**
 * Clamps any caller-supplied initial string to a single uppercase character so multi-character
 * project names can never wrap or overflow inside a small square icon tile.
 */
export function normalizeProjectIconInitial(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const first = Array.from(trimmed)[0] ?? "";
  return Array.from(first.toUpperCase())[0] ?? "";
}

/** Extracts the single uppercase fallback initial for a project display name. */
export function projectIconInitial(displayName: string): string {
  return normalizeProjectIconInitial(projectIconPlaceholderLabelFromDisplayName(displayName));
}

/**
 * A project's icon: its chosen image, or a colored square carrying its initial.
 *
 * Geometry lives here, not at the call site. It used to be five copies of the same
 * width/height/radius/centering block, which is how the radius drifted apart in the first
 * place — pass a `size` and the shape follows.
 */

export function ProjectIconView({
  iconDataUri,
  initial,
  projectViewKey,
  size,
  textStyle,
  testID,
}: {
  iconDataUri: string | null;
  initial: string;
  projectViewKey: string;
  size: number;
  textStyle: StyleProp<TextStyle>;
  testID?: string;
}) {
  const normalizedInitial = normalizeProjectIconInitial(initial);
  // The uploaded image is sized but never clipped — see projectIconRadius.
  const box = useMemo(() => ({ width: size, height: size }), [size]);
  const fallbackStyles = useMemo(
    () => [
      box,
      { borderRadius: projectIconRadius(size) },
      FALLBACK_LAYOUT,
      { backgroundColor: identityColor(deriveIdentityColorName(projectViewKey)) },
    ],
    [box, size, projectViewKey],
  );
  const textStyles = useMemo(() => [textStyle, WHITE_TEXT], [textStyle]);

  const fallback = useMemo(
    () => (
      <View style={fallbackStyles} testID={testID}>
        <Text style={textStyles} numberOfLines={1}>
          {normalizedInitial}
        </Text>
      </View>
    ),
    [fallbackStyles, normalizedInitial, testID, textStyles],
  );

  return iconDataUri ? (
    <ProjectIconImage dataUri={iconDataUri} fallback={fallback} style={box} testID={testID} />
  ) : (
    fallback
  );
}
