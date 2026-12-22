import type { ReactNode } from "react";
import type { ViewProps } from "react-native";
import type { KeyboardTranslation } from "./context";

export type KeyboardTranslateViewProps = ViewProps & { children: ReactNode } & (
    | {
        enabled?: boolean;
        keyboardGap?: number;
        /** Extra space inside this viewport. */
        localClearance?: number;
        bottomClearance?: never;
      }
    | (KeyboardTranslation & { localClearance?: never })
  );
