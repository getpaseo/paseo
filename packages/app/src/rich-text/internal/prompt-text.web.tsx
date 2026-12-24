import { useMemo, type ReactElement, type ReactNode } from "react";
import { AppearanceText } from "@/appearance/text";
import { MESSAGE_TEXT_DATASET } from "@/constants/message-text";
import type { PromptTextProps } from "../prompt/types";
import { TokenPill } from "./pill.web";
import { renderSent, type Paint } from "./presentation";

// A sent prompt as static text and pills. A transcript mounts one per message, so this builds no
// editor.
//
// The DOM reads back as the source: every child is either a text node holding a run of it, or a
// pill that carries the run it stands for in `data-token-source`. Mapping a DOM range to source
// offsets depends on that, so put nothing else between them.

/** Marks the element whose DOM reads back that way, apart from other message text. */
const PROMPT_TEXT_DATASET = { ...MESSAGE_TEXT_DATASET, promptText: "true" };
export const PROMPT_TEXT_SELECTOR = '[data-prompt-text="true"]';

const DOM_PAINT: Paint<ReactNode> = {
  text: (source) => source,
  pill: (pill, start) => <TokenPill key={start} surface="text" pill={pill} />,
};

export function PromptText({ source, prompt, style, testID }: PromptTextProps): ReactElement {
  const painted = useMemo(() => renderSent(prompt, source, DOM_PAINT), [prompt, source]);
  return (
    <AppearanceText selectable style={style} testID={testID} dataSet={PROMPT_TEXT_DATASET}>
      {painted}
    </AppearanceText>
  );
}
