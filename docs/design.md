# Design

Tokens live in `packages/app/src/styles/theme.ts`.

## 1. Character

Keep the interface quiet, spacious, and plain. Every visual element serves either acting on the work or understanding it. Reuse an existing component before creating a new one; two surfaces doing the same thing in different ways means one is wrong.

## 2. Component reuse

A semantic element used in three or more places belongs in `packages/app/src/components/ui/` or `packages/app/src/components/headers/`. Lint enforces the hard ones (`paseo/no-raw-pressable`, `paseo/no-raw-text-input`, `paseo/no-raw-settings-row`, `paseo/sf-symbol-boundary`).

| Need                               | Primitive                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Button / icon action / edit pencil | `<Button>` / `<ToolbarButton>` / `<TitleEditButton>`                                                               |
| Chrome icon / open tab count       | `<Icon name="…" />` / `<TabCountIcon count={n} />` (SF Symbols on iOS, Lucide elsewhere; menus/rows stay Lucide)   |
| Form input / search input          | `<Field>` + `<FormTextInput>` / `<SearchField>`                                                                    |
| Menu row / track row               | `<MenuItem>` / `<ComposerTrackRow>`                                                                                |
| Pressable row / nested-control row | `<PressHighlight>` (owns pressed fill) / `<PressRow>` (Android text swallows presses)                              |
| Settings section heading           | `<SettingsSection>` (`link` prop for docs links)                                                                   |
| Confirmation / menus               | `confirmDialog` / `<DropdownMenu>` / `<ContextMenu>`                                                               |
| Status pill / dot / pill / FAB     | `<StatusBadge>` / `<StatusDot>` / `<Pill>` / `<FloatingActionButton>` (reserve `FLOATING_ACTION_BUTTON_CLEARANCE`) |

## 3. Hierarchy

Convey hierarchy through weight and color, not size. Most UI text is `fontSize.base` (14px web/desktop, 15px native default); metadata uses `fontSize.sm`. Readable prose (messages, composer, Markdown, PR prose) uses `fontSize.content` (15px web/desktop, 16px native). Code size stays independent.

- **Screen titles:** `<ScreenTitle>` (`400` compact, `300` desktop). Only New workspace and Welcome heroes are larger.
- **`fontWeight.medium`:** surfaces and groups (section labels, modal/sheet titles, dense metadata emphasis, tight callout actions).
- **`fontWeight.normal`:** items inside a surface (row titles, badges, callout titles, `<Field>` labels, `<SidebarSectionHeader>`).

Use `foreground` for primary content, `foregroundMuted` for context, and `foregroundExtraMuted` for passive chrome and the composer empty placeholder. Use the solid token instead of lowering SVG opacity (overlapping paths render unevenly).

Use `<Button variant="default">` (`accent`) at most once per page. Use `destructive` only inside `confirmDialog`; the triggering button on the page is `outline`.

## 4. Buttons and sizing

`<Button>` variants: `default` (single primary CTA), `secondary` (default paired action), `outline` (row action), `ghost` (chrome), `destructive` (inside confirms only).

`resolveControlSizing` chooses touch or pointer sizing from compact layout or `(pointer: coarse)` (`hasTouchPrimaryPointer`). It reads the pointer capability once at startup so attaching a trackpad to an iPad does not shrink controls, and a 2-in-1 keeps its launch sizing until reload. Use `bySizing({ touch, pointer })`, never `{ xs, md }` literals for hit targets or glyphs.

Omit `size` on ordinary pages, dialogs, and forms (`32px` pointer, `44px` touch). Reserve `size="sm"` (`28px` pointer, `32px` touch) for tight chrome and nested settings rows; never pick a size from `useIsCompactFormFactor()`. Dense touch toolbars use `36pt` discs in a `44pt` row (`TOOLBAR_DISC_SIZE`), and the composer corner radius is concentric with the trailing disc. Controls in a row share one size contract (`controlHeightForLayout`), and disabled controls lower `opacity` only.

For `<Icon>` in headers, toolbars, sidebars, and overlays, omit `size` and `color` (24pt `foreground` in touch pills/capsules, 16px `foregroundMuted` bare on pointer layouts; `bareTone` for quieter chrome, `size`/`tone` only on its own fill). Pair SF Symbols and Lucide glyphs in `packages/app/src/components/ui/icon/internal/registry.ts` with measured extents in `internal/symbol-optics.ts`. Never import `expo-symbols` outside `packages/app/src/components/ui/icon/`.

## 5. Borders

Built-in themes derive three translucent border rungs in `deriveBorderLadder`:

- `border`: flat seams, cards, dividers, resting composer frame, internal modal dividers.
- `borderAccent`: interactive edges (buttons, pills, triggers, hovered inputs, menu separators) and floating overlays.
- `borderFocus`: focused inputs and composer.

Filled form controls reserve a 1px transparent border at rest and step to `borderAccent` / `borderFocus` so state changes never shift geometry. Do not borrow surface fills or text tokens for borders. Use `settingsStyles.card` with `settingsStyles.rowBorder` between rows (never on the first row).

## 6. Pickers and menus

| Need                                         | Primitive                                                     |
| -------------------------------------------- | ------------------------------------------------------------- |
| Trigger menu (< ~10 items) / searchable list | `<DropdownMenu>` / `<Combobox>`                               |
| Right-click / long-press actions             | `<ContextMenu>` (disable mobile long-press on draggable rows) |
| Multi-field task or form / confirmation      | `<AdaptiveModalSheet>` (never raw `Modal`) / `confirmDialog`  |

Menus share one engine in `packages/app/src/components/ui/menu/`. Do not add a third implementation:

- `compactMode="sheet"` is opt-in per menu (`ContextMenu` defaults to sheet).
- Put a decision behind a submenu when the current value matters more than listing every option.
- Keep `selected` (check only, no fill) separate from `active` (submenu open fill, no check). Put icons on options, not root rows.
- When items differ by form factor, write one component per surface sharing item components instead of branching on `isMobile`.

`<AdaptiveModalSheet>` owns content insets, safe-area padding, and its `SheetHeaderView` title row (`SheetHeaderIconButton` for actions). Bottom dialog owns the dim when dialogs stack.

## 7. Density and rhythm

Settings detail, projects detail, and list+detail content center in a max-width `720` column (beside a fixed `360px` list column). Workspace and chat surfaces span full width, with `MAX_CONTENT_WIDTH` on the composer.

`<SettingsSection>` owns its own bottom margin; explain a section or group with its `info` tooltip, never a muted paragraph between header and card. Row explanations belong in `settingsStyles.rowHint`. Nested rows under `<SettingsCollapsibleRow>` shrink through `row-density.tsx` rather than manual padding. Never compress rows below established density.

## 8. Alignment

Align elements to their glyphs, not their boxes. Hit areas grow outward from aligned content. When a glyph looks off center because of optical weight, adjust it optically and leave a comment stating the offset is optical.

## 9. Responsiveness

`md: 600` is the compact/wide layout boundary. Do not add a separate density breakpoint; touch sizing follows `resolveControlSizing` (§4). Measured content width constraints (like composer `COMPACT_CONTENT_WIDTH`) remain independent.

List+detail sections use `<SettingsListAndItem>`, gated on window width (`SETTINGS_LIST_AND_ITEM_MIN_WIDTH`) so the open item sits beside the `360` list without losing scroll or drafts on resize. Local space budgets shrink app navigation synchronously when needed; widening restores saved widths.

Each window edge has one safe-area owner via `WindowLayoutProvider` / `WindowLayoutSurface`. Surfaces apply insets once and never stack extra padding underneath; overlays drawing against the window follow [floating-panels.md Gotcha 8](floating-panels.md#gotcha-8--read-safe-area-insets-where-the-overlay-draws). Electron window controls are top-corner obstructions declared by each surface, not a compact condition.

## 10. Copy and voice

Use sentence case (proper nouns retain casing), imperative button verbs, and direct error copy. Omit trailing periods on labels, buttons, titles, and single-clause hints.

- Hide fields whose capability does not apply instead of disabling them with an explanation.
- Helper copy and subtext are opt-in and rare (validation errors are the exception). State a fact once.
- Canonical terms: `workspace` (not "checkout"), `host` (except "Restart daemon"), `project` (not "repo"), `provider` (not "model provider"), `agent` (not "session").

## 11. States

Load inline with `<LoadingSpinner>` leading the line (`hintStatus="busy"` / `"pending"`). Use `statusDanger` for inline errors (never `palette.red`), `<Alert>` for page-level notices (one per region), and `useSidebarCallouts()` for cross-cutting sidebar callouts. Changing state must never shift layout; reserve loaded dimensions.

## 12. List rows

Trailing `ChevronRight` means navigation (`<SettingsDetailRow>`); rotating chevron means expansion (`<SettingsCollapsibleRow>`). Row actions use a `<DropdownMenu>` kebab before any chevron, revealed with `useShowsRowControlsWithoutHover()` (`@/hooks/hover-reveal`).

## 13. Status pills and badges

Use one token per status signal (`statusSuccess`, `statusDanger`, `statusWarning`, `statusMerged`) everywhere, rendered through `<StatusBadge>`. Status dots use their separate band (`statusDot*` via `getStatusDotColor`) at 90% gamut chroma, `L=0.62` light / `L=0.72` dark, because small solid dots disappear at status-band chroma and cluster into dark blobs at lower lightness.

Identity badges use the fixed ten-color table (`identityColor` for fills, `identityTint` for tinted grounds, `identityForeground` matching the status family lightness/chroma so badges beside CI checks do not shout). Regenerate token sets together; never nudge one hue.

## 14. Forbidden

- `fontWeight.medium` on row titles, body text, badges, or callout titles; color changes for disabled state.
- Raw `Pressable`/`Touchable*` (`paseo/no-raw-pressable`), raw `EditingTextInput` outside the allowlist (`paseo/no-raw-text-input`), or `withUnistyles` around text inputs.
- Raw `ActivityIndicator` (use `<LoadingSpinner>`; not currently lint-enforced) or raw `Modal` for focused tasks.
- `onHoverIn`/`onHoverOut` to drive hover-revealed state across nested pressables. Follow [hover.md](hover.md).
- Raw DOM APIs without `isWeb`, spacing outside the scale, or hardcoded colors outside the palette/identity table.
- Muted paragraphs between a section header and its card (§7), "checkout" in UI copy, destructive actions without `confirmDialog`, or bespoke status pills.
- Icons drawn from `<View>`s, or importing `expo-symbols` outside `packages/app/src/components/ui/icon/` (`paseo/sf-symbol-boundary`).
