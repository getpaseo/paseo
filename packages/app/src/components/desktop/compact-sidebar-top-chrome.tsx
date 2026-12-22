import { TitlebarDragRegion } from "./titlebar-drag-region";
import { WindowChromeSafeArea } from "@/utils/desktop-window";

export function CompactSidebarTopChrome() {
  return (
    <WindowChromeSafeArea placement="below">
      <TitlebarDragRegion inWorkspaceDrawer />
    </WindowChromeSafeArea>
  );
}
