import type { CSSProperties, ReactElement } from "react";
import { withUnistyles } from "react-native-unistyles";
import { MaterialFileIcon } from "@/components/material-file-icon";
import type { Theme } from "@/styles/theme";
import type { Pill } from "./presentation";

// A file, command or skill drawn inline in a prompt. The pill is a DOM span: it lives inside the
// prompt's text, where a React Native view would break the line into blocks.

// 2 px short of the line it sits in, so a line with a pill is as tall as a line without. `lh` is the
// line height the pill inherits from the surrounding text.
const HEIGHT = "calc(1lh - 2px)";

export interface PillAppearance {
  fills: Record<Pill["fill"], string>;
  inks: Record<Pill["ink"], string>;
  selectedOutline: string;
  paddingX: number;
  iconGap: number;
  iconSize: number;
  radius: number;
}

/**
 * In the editor a pill is one character: the editor selects it whole and `selected` outlines it. In
 * read-only text the browser selects its label along with the text around it.
 */
type PillViewProps = { pill: Pill; appearance: PillAppearance } & (
  | { surface: "editor"; selected: boolean }
  | { surface: "text" }
);

export function pillAppearance(theme: Theme): { appearance: PillAppearance } {
  return {
    appearance: {
      fills: {
        interactionHighlight: theme.colors.interactionHighlight,
        promptAccentFill: theme.colors.promptAccentFill,
      },
      inks: { foreground: theme.colors.foreground, promptAccent: theme.colors.promptAccent },
      selectedOutline: theme.colors.borderFocus,
      paddingX: theme.spacing[1],
      iconGap: theme.spacing[1],
      iconSize: theme.iconSize.xs,
      radius: theme.borderRadius.base,
    },
  };
}

function pillStyle(appearance: PillAppearance, pill: Pill): CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    gap: appearance.iconGap,
    maxWidth: "100%",
    boxSizing: "border-box",
    height: HEIGHT,
    paddingInline: appearance.paddingX,
    borderRadius: appearance.radius,
    backgroundColor: appearance.fills[pill.fill],
    color: appearance.inks[pill.ink],
    cursor: "default",
    whiteSpace: "pre",
  };
}

const LABEL_STYLE: CSSProperties = {
  // The label gives the pill its baseline, so it sits on the text baseline of its line.
  alignSelf: "baseline",
  lineHeight: HEIGHT,
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
};

function iconStyle(appearance: PillAppearance): CSSProperties {
  return {
    display: "inline-flex",
    flexShrink: 0,
    width: appearance.iconSize,
    height: appearance.iconSize,
  };
}

function editorPillStyle(appearance: PillAppearance, pill: Pill, selected: boolean): CSSProperties {
  let outline = "none";
  if (selected) outline = `1px solid ${appearance.selectedOutline}`;
  return {
    ...pillStyle(appearance, pill),
    // An outline draws over the pill without changing its size.
    outline,
    outlineOffset: -1,
    // A pill reads as one piece of the prompt, so its label is never selected on its own.
    userSelect: "none",
  };
}

/** Finds the pills of read-only text. Only there does one element carry both attributes. */
export const TEXT_PILL_SELECTOR = "[data-token-kind][data-token-source]";

/** The run of the prompt a pill of read-only text stands for. */
export function textPillSource(pill: Element): string {
  return pill.getAttribute("data-token-source")!;
}

/** What a pill in read-only text says beyond what it shows. */
function textPillAttributes(pill: Pill) {
  const attributes = { "data-token-source": pill.source };
  if (pill.label === pill.title) return attributes;
  // A title only describes a span. A role that takes a name lets the full value be read instead of
  // the shortened label.
  return { ...attributes, role: "img", "aria-label": pill.title };
}

export function PillView(props: PillViewProps): ReactElement {
  const { pill, appearance } = props;
  const showsFileIcon = pill.icon === "materialFile";
  const style =
    props.surface === "editor"
      ? editorPillStyle(appearance, pill, props.selected)
      : pillStyle(appearance, pill);
  return (
    <span
      data-testid="prompt-token-pill"
      data-token-kind={pill.kind}
      title={pill.title}
      style={style}
      {...(props.surface === "text" ? textPillAttributes(pill) : null)}
    >
      {showsFileIcon && (
        <span aria-hidden style={iconStyle(appearance)}>
          <MaterialFileIcon fileName={pill.label} size={appearance.iconSize} />
        </span>
      )}
      <span style={LABEL_STYLE}>{pill.label}</span>
    </span>
  );
}

function EditorPillView(props: { pill: Pill; selected: boolean; appearance: PillAppearance }) {
  return <PillView surface="editor" {...props} />;
}

const ThemedEditorPill = withUnistyles(EditorPillView);

/**
 * A pill that follows the theme by itself, for the editor. `withUnistyles` wraps it in an element,
 * so read-only text themes its pills from outside the text instead.
 */
export function EditorPill(props: { pill: Pill; selected: boolean }): ReactElement {
  return <ThemedEditorPill {...props} uniProps={pillAppearance} />;
}
