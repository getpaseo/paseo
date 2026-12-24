import type { ReactElement } from "react";
import { AppearanceText } from "@/appearance/text";
import { MESSAGE_TEXT_DATASET } from "@/constants/message-text";
import type { PromptTextProps } from "../prompt/types";

// Plain implementation: the prompt as selectable text, exactly as written. It ignores `prompt`.

export function PromptText({ source, style, testID }: PromptTextProps): ReactElement {
  return (
    <AppearanceText selectable style={style} testID={testID} dataSet={MESSAGE_TEXT_DATASET}>
      {source}
    </AppearanceText>
  );
}
