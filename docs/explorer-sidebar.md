# Explorer Sidebar and Side Pane

Explorer is a dedicated dock/overlay for workspace tools; the side pane is an ordinary workspace pane created on demand.

## Compatibility & Ownership

- Persisted layouts keep the literal `"explorer"` pane id and `explorerPaneIdByWorkspace`.
- Explorer can never replace the main workspace canvas, even when visible or restoring a saved layout.
- `PresentedWorkspaceProvider` (not the route) owns which workspace renders so the deck and Explorer width switch in one commit. It uses React state from its own task because `useSyncExternalStore` renders urgently ahead of the first frame.
- Do not wrap the Explorer host or gesture roots in appearance keys.

## Compact Sheets

- Compact sheets render on the app overlay host above both sidebars (`useSheetPaneBridge` stays at the workspace boundary; both hosts forward the same Gorhom queue. See [floating-panels.md Gotcha 7](floating-panels.md#gotcha-7--a-sheet-cannot-read-context-from-its-call-site)).
- `sheetsByWorkspace` stays in opening order and is never reordered (moving a sheet remounts its panel).
- A sheet opened for an unseen workspace waits until that workspace arrives on screen.
- **Unsaved-work limit:** widening the layout still moves a compact sheet's tab into a pane and drops edits autosave has not started writing.

## Space Budget & Layout

- Docked Explorer reserves at least `240pt` (or the active panel's `minWidth`) plus `360pt` for the workspace. App navigation yields synchronously in `solveShellLayout` without changing its saved open state.
- Compact overlay selection and saved dock visibility are independent. Folding changes geometry, not either mode's intent.
- Compact tabs show no inline close buttons and scroll at natural width; pointer tabs shrink toward their minimum first.

## Placement Intent

| Mode      | New target               | Existing target            |
| --------- | ------------------------ | -------------------------- |
| `pane`    | opens in requested pane  | moves to requested pane    |
| `prefer`  | opens in requested pane  | stays where user placed it |
| `focused` | opens in focused pane    | focuses where it lives     |
| `ambient` | opens in compatible pane | focuses where it lives     |

Implicit opens use `prefer` so they never yank an existing tab out of a user-chosen pane. Closing an auto-opened PR tab opts that workspace out of future automatic PR opens.
