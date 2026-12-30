import type { ReactNode } from "react";
import type { LinkHoverEvent, LinkPressEvent } from "react-native-enriched-markdown";
import type { AssistantFileLinkSource } from "@/assistant-file-links";

export type LinkHoverSubject =
  | { kind: "web"; url: string }
  | { kind: "source"; source: AssistantFileLinkSource };

export interface LinkHoverProps {
  markdown: string;
  describeHover: (link: LinkPressEvent) => LinkHoverSubject | null;
  children: ReactNode;
}

export interface LinkHoverHandlers {
  onLinkHover: (event: LinkHoverEvent) => void;
}

/** Non-GPUI hosts handle link hover in their own renderer (Web) or have no hover pointer (mobile). */
export function LinkHover({ children }: LinkHoverProps) {
  return children;
}

export function useLinkHover(): LinkHoverHandlers | null {
  return null;
}
