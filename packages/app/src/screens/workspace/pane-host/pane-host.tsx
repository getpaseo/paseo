import { memo } from "react";
import { SinglePaneHost, type SinglePaneHostProps } from "./single-pane-host";
import { SplitPaneHost, type SplitPaneHostProps } from "./split-pane-host";

export type PaneHostProps =
  | ({ presentation: "split" } & SplitPaneHostProps)
  | ({ presentation: "single" } & SinglePaneHostProps);

/**
 * Hosts one pane of the enclosing workspace. A pane in a split layout draws its own tab rail; a
 * single presented pane leaves tab switching to the workspace header.
 */
export const PaneHost = memo(function PaneHost(props: PaneHostProps) {
  if (props.presentation === "split") {
    return <SplitPaneHost {...props} />;
  }
  return <SinglePaneHost {...props} />;
});
