# Split view

Split view shows several workspaces side by side on layouts that split panes. Each side is a whole workspace with its own header, tabs, pane splits and Explorer. Pane splits divide one workspace; split view divides the deck between workspaces. The [side pane](explorer-sidebar.md#side-pane) is a pane inside one workspace and never leaves it.

`packages/app/src/screens/workspace/workspace-split-view.ts` owns the rules. `packages/app/src/stores/workspace-split-store.ts` persists the result. The deck in `packages/app/src/app/h/[serverId]/workspace/[workspaceId]/index.tsx` renders it.

## The deck renders the split

The workspace deck already keeps recently used workspaces mounted and hides the inactive ones. A split positions mounted entries side by side instead of hiding them, so adding, removing or moving a side never remounts a workspace and its unsent drafts survive. The split holds at most `WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES` sides for the same reason: a side past the deck's limit would unmount. Retention treats every visible side as active, so sides never expire on the inactive TTL.

Compact and single-pane layouts keep the saved split and show the active workspace alone. Widening the window shows the split again.

## Focus is the route

Exactly one side is the route's workspace. It owns keyboard shortcuts, sidebar selection and the URL. Pressing into another side navigates to it with `navigateToWorkspace()`, so focus moves through the same path as any other workspace navigation. Choosing a workspace outside the split in the sidebar replaces the focused side.

React Native Web does not forward `onPointerDownCapture` from `View`. The focus change attaches a capture listener to the DOM node instead (`packages/app/src/hooks/use-pointer-down-capture.web.ts`), so a press on a button in another side both focuses that side and reaches the button.

## On screen is not focused

The unfocused sides render with `isRouteFocused: false`. Anything that loads a workspace's data or reconciles its tabs must follow whether the workspace is on screen (`useRetainedPanelActive()`), not whether it is focused. Gating them on focus left unfocused sides on a spinner or "No tabs are available yet". Focus still decides shortcuts, selection and focused-pane state.

## Dragging from the sidebar

On web, dragging a sidebar workspace row over the deck targets the left or right half of the side under the pointer: the workspace is inserted there, a workspace already shown moves, and a full split replaces the side. The drag runs on DOM pointer events outside the sidebar's dnd-kit reorder context and only acts once the pointer is over the deck, so clicking and reordering rows keep working. The preview matches the pane drop preview in `packages/app/src/components/split-drop-zone.tsx`.
