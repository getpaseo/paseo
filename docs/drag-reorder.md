# Drag to reorder

A list the user can reorder renders through `SortableList` and `DragHandle` from `@/dnd`. The Usage cards (`packages/app/src/usage/list.tsx`, `packages/app/src/usage/card.tsx`), the Providers list (`packages/app/src/provider-settings/internal/provider-list.tsx`), the agent profile roster (`packages/app/src/agent-profiles/settings/`), and the sidebar workspace/project lists (`packages/app/src/components/sidebar/workspaces/internal/sidebar-drag-sequence.tsx`) are the reference.

| Platform | How a drag starts                                                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Web      | Pointer drag via `@/dnd`. With `handleOnly`, only `<DragHandle>` starts it, and the handle reorders by keyboard (`Space`/`Enter`, arrows, `Escape`).   |
| GPUI     | Native pointer-drag capture via `@/dnd` (`pointer-driver.gpui.tsx`) and keyboard reordering through `<DragHandle>`.                                    |
| Native   | Hold the handle for 180 ms without moving more than 4 px. The list's pan gesture activates on the UI thread and owns the touch until the finger lifts. |

## The scroll view must host the drag

On native, arming a drag calls `useContentDrag().setActive(true)` from `@/components/ui/content-drag` on the nearest scroll view so it stops scrolling until the drag ends. On every platform, connecting the enclosing scroll view with `useDragScrollContainer` from `@/dnd` provides edge auto-scrolling and live scroll-delta hit-test updates while dragging.

These surfaces already host content drags and connect `useDragScrollContainer`:

- `AdaptiveModalSheet` (desktop dialog and compact bottom sheet).
- `PageLayout`, for a settings page or any other full page.
- `ScrollView` from `@/components/ui/scroll-view`, for native content-drag arbitration inside and outside a sheet (add `useDragScrollContainer` when mounting a `SortableList` directly in a custom scroller).

If you put a reorderable list in another scroll view, such as a third-party keyboard-aware one, wrap it with `withContentDrag` from `@/components/ui/content-drag` and connect `useDragScrollContainer`. `packages/app/src/components/page-layout/index.tsx` shows the pattern. A plain `ScrollView` from `react-native` breaks the drag.

Inside a sheet, `ScrollView` also registers the drag gesture with the sheet, so the sheet's pan-to-close waits for it.

## Where the grip goes

The grip hangs in the row's leading padding, absolutely positioned over the full row height. The row's content keeps the same left rail as rows that cannot be reordered, and the grip does not take a column. On a pointer device the grip shows on hover, focus, or while dragging. On touch and compact layouts it always shows, because there is no hover. A settings list row does all of this when you pass it `handle`.

## Test with a page that scrolls

A list that fits on the screen does not show the bug, because the page has nothing to scroll. Test on a phone with enough rows that the page scrolls. Then check both directions:

1. Hold the grip and drag a row past two others. The new order is saved.
2. Swipe quickly on a row body. The page scrolls and the order stays the same.

On an Android emulator, `adb shell input swipe` does not hold still long enough to arm the drag. Send `input motionevent DOWN`, wait 500 ms, then send `MOVE` events and `UP`.
