import {
  TOOLBAR_CONTROL_GAPS,
  TOOLBAR_DISC_SIZES,
  TOOLBAR_LABEL_PADDING,
  toolbarGlyphsFor,
  type ControlSizing,
  type ToolbarGlyphs,
} from "@/components/ui/control-geometry";

/**
 * How much of the toolbar shows, widest first. Each step drops something before the next:
 * carets and labels, then the mode and profile labels, then the thinking, mode and feature controls
 * fold into the model control's sheet (`compact` when both profile and model labels fit,
 * `compactTight` on phones where the profile collapses to its icon so the model keeps its family
 * label), then the model's own label (`iconOnly`).
 */
export type ComposerControlDensity =
  | "full"
  | "condensed"
  | "tight"
  | "compact"
  | "compactTight"
  | "iconOnly";

const DENSITY_LADDER: readonly ComposerControlDensity[] = [
  "full",
  "condensed",
  "tight",
  "compact",
  "compactTight",
  "iconOnly",
];

export interface ComposerControlPresence {
  hasModel: boolean;
  hasThinking: boolean;
  hasMode: boolean;
  features: readonly ComposerFeatureControlPresence[];
  /** Active profile name rendered in its own toolbar pill beside the model selector, when any. */
  profileLabel?: string | null;
  /** The plugin items' measured width in the toolbar row; 0 when none of them renders anything. */
  pluginItemsWidth: number;
  fontScale: number;
}

export type ComposerFeatureControlPresence =
  | { type: "toggle" }
  /** `label` is what the toolbar trigger draws; null for an icon-only trigger. */
  | { type: "select"; label: string | null };

export interface ComposerControlPresentation {
  showCarets: boolean;
  showProfileLabel: boolean;
  showThinkingLabel: boolean;
  showModeLabel: boolean;
  aggregateFeatures: boolean;
  /** Thinking, mode and features live in the model control's sheet. */
  foldControls: boolean;
  showModelLabel: boolean;
}

/** What each toolbar control takes up in the row, which is what the density budget sums. */
export interface ComposerToolbarGeometry {
  /** An icon-only control's width in the row. */
  controlSize: number;
  glyphs: ToolbarGlyphs;
  controlGap: number;
  iconLabelGap: number;
  /** A labelled control's padding on each side. */
  labelPadding: number;
  caretSize: number;
}

/** The toolbar's measurements under a control sizing; see `resolveControlSizing`. */
export function composerToolbarGeometry(sizing: ControlSizing): ComposerToolbarGeometry {
  return {
    controlSize: TOOLBAR_DISC_SIZES[sizing],
    glyphs: toolbarGlyphsFor(sizing),
    controlGap: TOOLBAR_CONTROL_GAPS[sizing],
    iconLabelGap: 4,
    labelPadding: TOOLBAR_LABEL_PADDING,
    caretSize: 14,
  };
}

const DENSITY_HYSTERESIS = 12;
/** The model label's narrowest useful width: enough for the model family, such as "GPT-6…". */
const MODEL_FAMILY_LABEL_WIDTH = 56;
/**
 * Model label width required before unfolding a profile text label beside it in the compact
 * toolbar, so two-word model names ("Ten second…", "Claude Sonnet…") survive word truncation.
 */
const COMPACT_MODEL_WITH_PROFILE_LABEL_WIDTH = 92;
/** Shared max width (px) for the profile pill's text label in both layout budgeting and styles. */
export const MAX_PROFILE_TOOLBAR_LABEL_WIDTH = 120;
const PROFILE_LABEL_CHAR_WIDTH = 9;
const MIN_FOLDED_CONTROL_GAP = 4;

function hasActiveProfile(profileLabel: string | null | undefined): boolean {
  return Boolean(profileLabel?.trim());
}

function estimateProfileLabelWidth(label: string, fontScale: number): number {
  return (
    Math.min(MAX_PROFILE_TOOLBAR_LABEL_WIDTH, Array.from(label).length * PROFILE_LABEL_CHAR_WIDTH) *
    fontScale
  );
}

function resolveProfileControlWidth(
  profileLabel: string | null | undefined,
  fontScale: number,
  geometry: ComposerToolbarGeometry,
  withCaret: boolean,
): number {
  const trimmed = profileLabel?.trim();
  if (!trimmed) return 0;
  const labelWidth = estimateProfileLabelWidth(trimmed, fontScale);
  return (
    labelledChrome(geometry) +
    (withCaret ? geometry.iconLabelGap + geometry.caretSize : 0) +
    labelWidth
  );
}

function normalizedFontScale(fontScale: number): number {
  return Number.isFinite(fontScale) ? Math.max(1, fontScale) : 1;
}

function sumControlWidths(widths: number[], geometry: ComposerToolbarGeometry): number {
  if (widths.length === 0) return 0;
  return (
    widths.reduce((total, width) => total + width, 0) + (widths.length - 1) * geometry.controlGap
  );
}

function estimateLabelWidth(label: string, fontScale: number): number {
  return Array.from(label).length * 7 * fontScale;
}

/** A labelled control's fixed chrome: its padding, its glyph, and the gap to its label. */
function labelledChrome(geometry: ComposerToolbarGeometry): number {
  return geometry.labelPadding * 2 + geometry.glyphs.label.size + geometry.iconLabelGap;
}

function resolveFeatureControlWidth(
  feature: ComposerFeatureControlPresence,
  fontScale: number,
  geometry: ComposerToolbarGeometry,
): number {
  if (feature.type === "toggle" || feature.label === null) return geometry.controlSize;
  return (
    geometry.controlSize +
    geometry.iconLabelGap +
    geometry.labelPadding * 2 +
    estimateLabelWidth(feature.label, fontScale)
  );
}

function resolveCondensedFloor(
  controls: ComposerControlPresence,
  geometry: ComposerToolbarGeometry,
): number {
  const fontScale = normalizedFontScale(controls.fontScale);
  const chrome = labelledChrome(geometry);
  const profileWidth = resolveProfileControlWidth(
    controls.profileLabel,
    fontScale,
    geometry,
    false,
  );
  const widths: number[] = [];
  if (profileWidth > 0) widths.push(profileWidth);
  if (controls.hasModel) widths.push(chrome + 60 * fontScale);
  if (controls.hasThinking) widths.push(geometry.controlSize);
  if (controls.hasMode) widths.push(chrome + 96 * fontScale);
  if (controls.features.length > 0 || controls.pluginItemsWidth > 0) {
    widths.push(geometry.controlSize);
  }
  return sumControlWidths(widths, geometry);
}

function resolveFullFloor(
  controls: ComposerControlPresence,
  geometry: ComposerToolbarGeometry,
): number {
  const fontScale = normalizedFontScale(controls.fontScale);
  const chrome = labelledChrome(geometry);
  const caret = geometry.caretSize;
  const profileWidth = resolveProfileControlWidth(controls.profileLabel, fontScale, geometry, true);
  const widths: number[] = [];
  if (profileWidth > 0) widths.push(profileWidth);
  if (controls.hasModel) widths.push(chrome + caret + 70 * fontScale);
  if (controls.hasThinking) widths.push(chrome + geometry.iconLabelGap + caret + 48 * fontScale);
  if (controls.hasMode) widths.push(chrome + geometry.iconLabelGap + caret + 96 * fontScale);
  for (const feature of controls.features) {
    widths.push(resolveFeatureControlWidth(feature, fontScale, geometry));
  }
  if (controls.pluginItemsWidth > 0) widths.push(controls.pluginItemsWidth);
  return sumControlWidths(widths, geometry);
}

/** Model at its family label, with profile, thinking, mode and features as icon-only squares. */
function resolveTightFloor(
  controls: ComposerControlPresence,
  geometry: ComposerToolbarGeometry,
): number {
  const fontScale = normalizedFontScale(controls.fontScale);
  const widths: number[] = [];
  if (hasActiveProfile(controls.profileLabel)) widths.push(geometry.controlSize);
  if (controls.hasModel) {
    widths.push(labelledChrome(geometry) + MODEL_FAMILY_LABEL_WIDTH * fontScale);
  }
  if (controls.hasThinking) widths.push(geometry.controlSize);
  if (controls.hasMode) widths.push(geometry.controlSize);
  if (controls.features.length > 0 || controls.pluginItemsWidth > 0) {
    widths.push(geometry.controlSize);
  }
  return sumControlWidths(widths, geometry);
}

/**
 * Folded toolbar with both the profile label and a readable two-word model label fitting side by
 * side. Below this floor, `compactTight` drops the profile label to its icon first so the model
 * label is never crushed.
 */
function resolveCompactFloor(
  controls: ComposerControlPresence,
  geometry: ComposerToolbarGeometry,
): number {
  const fontScale = normalizedFontScale(controls.fontScale);
  const chrome = labelledChrome(geometry);
  if (!hasActiveProfile(controls.profileLabel)) {
    return chrome + MODEL_FAMILY_LABEL_WIDTH * fontScale;
  }
  const profileWidth = resolveProfileControlWidth(
    controls.profileLabel,
    fontScale,
    geometry,
    false,
  );
  const modelWidth = chrome + COMPACT_MODEL_WITH_PROFILE_LABEL_WIDTH * fontScale;
  const gap = Math.max(MIN_FOLDED_CONTROL_GAP, geometry.controlGap);
  return profileWidth + gap + modelWidth;
}

/**
 * Folded phone toolbar: an icon-only profile button beside the model control carrying at least its
 * model family label. Its thinking label is not budgeted: it gives way first via
 * `resolveModelTriggerLabels`.
 */
function resolveCompactTightFloor(
  controls: ComposerControlPresence,
  geometry: ComposerToolbarGeometry,
): number {
  const fontScale = normalizedFontScale(controls.fontScale);
  const modelFloor = labelledChrome(geometry) + MODEL_FAMILY_LABEL_WIDTH * fontScale;
  if (!hasActiveProfile(controls.profileLabel)) return modelFloor;
  const gap = Math.max(MIN_FOLDED_CONTROL_GAP, geometry.controlGap);
  return geometry.controlSize + gap + modelFloor;
}

function resolveDensityFloor(
  density: ComposerControlDensity,
  controls: ComposerControlPresence,
  geometry: ComposerToolbarGeometry,
): number {
  switch (density) {
    case "full":
      return resolveFullFloor(controls, geometry);
    case "condensed":
      return resolveCondensedFloor(controls, geometry);
    case "tight":
      return resolveTightFloor(controls, geometry);
    case "compact":
      return resolveCompactFloor(controls, geometry);
    case "compactTight":
      return resolveCompactTightFloor(controls, geometry);
    case "iconOnly":
      return 0;
  }
}

/**
 * The widest density whose floor fits `availableWidth`. Widening past the current density needs
 * the floor plus the hysteresis and keeping it tolerates the floor minus it, so a width near a
 * floor does not flip back and forth. `minimumDensity` is the widest density allowed.
 */
export function resolveComposerControlDensity(input: {
  availableWidth: number;
  currentDensity: ComposerControlDensity;
  controls: ComposerControlPresence;
  geometry: ComposerToolbarGeometry;
  minimumDensity?: ComposerControlDensity;
}): ComposerControlDensity {
  const current = DENSITY_LADDER.indexOf(input.currentDensity);
  const first = DENSITY_LADDER.indexOf(input.minimumDensity ?? "full");
  for (let step = first; step < DENSITY_LADDER.length; step += 1) {
    const density = DENSITY_LADDER[step];
    const floor = resolveDensityFloor(density, input.controls, input.geometry);
    let required = floor;
    if (step < current) required = floor + DENSITY_HYSTERESIS;
    if (step === current) required = floor - DENSITY_HYSTERESIS;
    if (input.availableWidth >= required) return density;
  }
  return "iconOnly";
}

const PRESENTATIONS: Record<ComposerControlDensity, ComposerControlPresentation> = {
  full: {
    showCarets: true,
    showProfileLabel: true,
    showThinkingLabel: true,
    showModeLabel: true,
    aggregateFeatures: false,
    foldControls: false,
    showModelLabel: true,
  },
  condensed: {
    showCarets: false,
    showProfileLabel: true,
    showThinkingLabel: false,
    showModeLabel: true,
    aggregateFeatures: true,
    foldControls: false,
    showModelLabel: true,
  },
  tight: {
    showCarets: false,
    showProfileLabel: false,
    showThinkingLabel: false,
    showModeLabel: false,
    aggregateFeatures: true,
    foldControls: false,
    showModelLabel: true,
  },
  compact: {
    showCarets: false,
    showProfileLabel: true,
    showThinkingLabel: true,
    showModeLabel: false,
    aggregateFeatures: true,
    foldControls: true,
    showModelLabel: true,
  },
  compactTight: {
    showCarets: false,
    showProfileLabel: false,
    showThinkingLabel: true,
    showModeLabel: false,
    aggregateFeatures: true,
    foldControls: true,
    showModelLabel: true,
  },
  iconOnly: {
    showCarets: false,
    showProfileLabel: false,
    showThinkingLabel: false,
    showModeLabel: false,
    aggregateFeatures: true,
    foldControls: true,
    showModelLabel: false,
  },
};

export function resolveComposerControlPresentation(
  density: ComposerControlDensity,
): ComposerControlPresentation {
  return PRESENTATIONS[density];
}

/**
 * Which labels the folded model control shows. `measuring` until every width is known, so the
 * control never paints a choice made without them.
 */
export type ModelTriggerLabels = "measuring" | "modelAndThinking" | "model";

/** Widths measured from the rendered model control, in points. */
export interface ModelTriggerMeasurements {
  /** The width the control may take. */
  availableWidth: number;
  /** The control with its model and thinking labels side by side, untruncated. */
  fullWidth: number;
}

/**
 * The thinking label goes first: it shows only while the model label fits beside it in full, so
 * the model label truncates only once the thinking label is gone. The web reports layout widths
 * rounded to whole pixels, so equal widths can hide a fraction of a pixel of overflow; only a
 * full width strictly below the available width is known to fit.
 */
export function resolveModelTriggerLabels(input: {
  hasThinking: boolean;
  measurements: Partial<ModelTriggerMeasurements>;
}): ModelTriggerLabels {
  if (!input.hasThinking) return "model";
  const { availableWidth, fullWidth } = input.measurements;
  if (availableWidth === undefined || fullWidth === undefined) return "measuring";
  return fullWidth < availableWidth ? "modelAndThinking" : "model";
}
