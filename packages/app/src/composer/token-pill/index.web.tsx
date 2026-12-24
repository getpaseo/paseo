import type { CSSProperties, ReactElement } from "react";
import { withUnistyles } from "react-native-unistyles";
import { MaterialFileIcon } from "@/components/material-file-icon";
import { composerLineHeight } from "@/composer/line-height";
import type { PromptToken } from "@/rich-text";
import type { Theme } from "@/styles/theme";

// A file, command or skill in the composer, drawn inline in the prompt. The pill is a DOM span: it
// lives inside the editor's text, where a React Native view would break the line into blocks.

type PillToken = Omit<PromptToken, "start" | "end">;

interface PillAppearance {
  /** Composer line height minus 2 px, so a line with a pill is as tall as a line without. */
  height: number;
  background: string;
  fileColor: string;
  commandColor: string;
  selectedOutline: string;
  paddingX: number;
  iconGap: number;
  iconSize: number;
  radius: number;
}

interface PillProps {
  token: PillToken;
  selected: boolean;
  appearance: PillAppearance;
}

function pillAppearance(theme: Theme): { appearance: PillAppearance } {
  return {
    appearance: {
      height: composerLineHeight(theme) - 2,
      background: theme.colors.surface2,
      fileColor: theme.colors.foreground,
      commandColor: theme.colors.accentBright,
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
  token: PillToken;
  selected: boolean;
}

function pillStyle({ appearance, token, selected }: PillStyleInput): CSSProperties {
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
    backgroundColor: appearance.background,
    color: token.kind === "file" ? appearance.fileColor : appearance.commandColor,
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

function TokenPill({ token, selected, appearance }: PillProps): ReactElement {
  const showsFileIcon = token.kind === "file";
  return (
    <span
      data-testid="composer-token-pill"
      data-token-kind={token.kind}
      title={token.title}
      style={pillStyle({ appearance, token, selected })}
    >
      {showsFileIcon && (
        <span aria-hidden style={iconStyle(appearance)}>
          <MaterialFileIcon fileName={token.label} size={appearance.iconSize} />
        </span>
      )}
      <span style={labelStyle(appearance)}>{token.label}</span>
    </span>
  );
}

const ThemedTokenPill = withUnistyles(TokenPill);

export function renderPromptToken(token: PillToken, state: { selected: boolean }): ReactElement {
  return <ThemedTokenPill token={token} selected={state.selected} uniProps={pillAppearance} />;
}
