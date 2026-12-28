import { useMemo, type ReactElement, type ReactNode } from "react";
import { withUnistyles } from "react-native-unistyles";
import { AppearanceText } from "@/appearance/text";
import { MESSAGE_TEXT_DATASET } from "@/constants/message-text";
import type { PromptTextProps } from "../prompt/types";
import { PillView, pillAppearance, type PillAppearance } from "./pill.web";
import { renderSent, type Paint, type Pill } from "./presentation";

// A sent prompt as static text and pills. A transcript mounts one per message, so this builds no
// editor.
//
// The DOM reads back as the source: every child is either a text node holding a run of it, or a
// pill that carries the run it stands for in `data-token-source`. Mapping a DOM range to source
// offsets depends on that, so put nothing else between them. That includes the element
// `withUnistyles` wraps around what it themes, so the whole text is themed from outside.

/** Marks the element whose DOM reads back that way, apart from other message text. */
const PROMPT_TEXT_DATASET = { ...MESSAGE_TEXT_DATASET, promptText: "true" };
export const PROMPT_TEXT_SELECTOR = '[data-prompt-text="true"]';

/** A run of plain text, or a pill at its offset, before the theme paints it. */
type Run = string | { pill: Pill; start: number };

const RUNS: Paint<Run> = {
  text: (source) => source,
  pill: (pill, start) => ({ pill, start }),
};

type ThemedPromptProps = Omit<PromptTextProps, "style"> & {
  // Not `style`: `withUnistyles` takes a prop of that name over.
  textStyle: PromptTextProps["style"];
  appearance: PillAppearance;
};

function PromptRuns({ source, prompt, textStyle, testID, appearance }: ThemedPromptProps) {
  const runs = useMemo(() => renderSent(prompt, source, RUNS), [prompt, source]);
  const painted: ReactNode[] = runs.map((run) => {
    if (typeof run === "string") return run;
    return <PillView key={run.start} surface="text" pill={run.pill} appearance={appearance} />;
  });
  return (
    <AppearanceText selectable style={textStyle} testID={testID} dataSet={PROMPT_TEXT_DATASET}>
      {painted}
    </AppearanceText>
  );
}

const ThemedPromptRuns = withUnistyles(PromptRuns);

export function PromptText({ style, ...props }: PromptTextProps): ReactElement {
  return <ThemedPromptRuns {...props} textStyle={style} uniProps={pillAppearance} />;
}
