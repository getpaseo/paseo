import type { CSSProperties, ReactElement } from "react";
import { withUnistyles } from "react-native-unistyles";
import { MaterialFileIcon } from "@/components/material-file-icon";
import type { Theme } from "@/styles/theme";
import { promptLineHeight } from "./line-height";
import type { Pill } from "./presentation";

// A file, command or skill drawn inline in a prompt. The pill is a DOM span: it lives inside the
// prompt's text, where a React Native view would break the line into blocks.

interface PillAppearance {
  /** Prompt line height minus 2 px, so a line with a pill is as tall as a line without. */
  height: number;
  fills: Record<Pill["fill"], string>;
  inks: Record<Pill["ink"], string>;
  selectedOutline: string;
  paddingX: number;
  iconGap: number;
  iconSize: number;
  radius: number;
}

interface TokenPillProps {
  pill: Pill;
  selected: boolean;
}

type PillViewProps = TokenPillProps & { appearance: PillAppearance };

function pillAppearance(theme: Theme): { appearance: PillAppearance } {
  return {
    appearance: {
      height: promptLineHeight(theme) - 2,
      fills: { surface2: theme.colors.surface2 },
      inks: { foreground: theme.colors.foreground, accentBright: theme.colors.accentBright },
      selectedOutline: theme.colors.borderFocus,
      paddingX: theme.spacing[1],
      iconGap: theme.spacing[1],
      iconSize: theme.iconSize.xs,
      radius: theme.borderRadius.base,
    },
  };
}

interface PillStyleInput {
  appearance: PillAppearance;
  pill: Pill;
  selected: boolean;
}

function pillStyle({ appearance, pill, selected }: PillStyleInput): CSSProperties {
  let outline = "none";
  if (selected) outline = `1px solid ${appearance.selectedOutline}`;
  return {
    display: "inline-flex",
    alignItems: "center",
    gap: appearance.iconGap,
    maxWidth: "100%",
    boxSizing: "border-box",
    height: appearance.height,
    paddingInline: appearance.paddingX,
    borderRadius: appearance.radius,
    backgroundColor: appearance.fills[pill.fill],
    color: appearance.inks[pill.ink],
    // An outline draws over the pill without changing its size.
    outline,
    outlineOffset: -1,
    // A pill reads as one piece of the prompt, so its label is never selected on its own.
    userSelect: "none",
    cursor: "default",
    whiteSpace: "pre",
  };
}

function labelStyle(appearance: PillAppearance): CSSProperties {
  return {
    // The label gives the pill its baseline, so it sits on the text baseline of its line.
    alignSelf: "baseline",
    lineHeight: `${appearance.height}px`,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
  };
}

function iconStyle(appearance: PillAppearance): CSSProperties {
  return {
    display: "inline-flex",
    flexShrink: 0,
    width: appearance.iconSize,
    height: appearance.iconSize,
  };
}

function PillView({ pill, selected, appearance }: PillViewProps): ReactElement {
  const showsFileIcon = pill.icon === "materialFile";
  return (
    <span
      data-testid="composer-token-pill"
      data-token-kind={pill.kind}
      title={pill.title}
      style={pillStyle({ appearance, pill, selected })}
    >
      {showsFileIcon && (
        <span aria-hidden style={iconStyle(appearance)}>
          <MaterialFileIcon fileName={pill.label} size={appearance.iconSize} />
        </span>
      )}
      <span style={labelStyle(appearance)}>{pill.label}</span>
    </span>
  );
}

const ThemedPillView = withUnistyles(PillView);

export function TokenPill({ pill, selected }: TokenPillProps): ReactElement {
  return <ThemedPillView pill={pill} selected={selected} uniProps={pillAppearance} />;
}
