# Unistyles Gotchas

`react-native-unistyles` v3 updates tracked native views via the ShadowRegistry without React renders. These are the traps that break that model.

## `useUnistyles()` Is Banned

`.oxlintrc.json` bans importing `useUnistyles` outside its 62-file burn-down list (files may only leave that list). The hook subscribes to every runtime change and forces lockstep re-renders of warm subtrees.

Use alternatives in order:

1. `StyleSheet.create((theme) => ...)` (default).
2. Static constants for values that never change with theme.
3. `withUnistyles(Component)` for leaf third-party props (watch the `> *` leak below).

Do not add new `useUnistyles()` calls. If none of (1)–(3) works (for example a Reanimated `Animated.View` below), move theme-reactive styling onto a plain wrapper or child `View` rather than adding a hook call; existing grandfathered sites stay on the burn-down list until migrated.

## Enforced Static Rules

- **No breakpoints or runtime geometry in native stylesheets:** read layout and safe areas from `useShellLayout()` / `ViewportProvider` (`unistyles-native-breakpoints.test.ts` fails CI).
- **No module-scope style reads:** Paseo starts on adaptive themes before async settings load, so module-scope reads bake the temporary theme (`unistyles-module-scope.test.ts` fails CI).
- **No static `theme` import for live UI colors:** that export is a dark-mode compat default.

## Dynamic Pixel Styles and Metadata Flattening

Avoid feeding changing pixel objects (`{ top, left }`, `{ maxHeight }`) into Unistyles-managed components on web; each distinct object inserts and deletes a rule in `#unistyles-web`. Use `inlineUnistylesStyle` (`@/styles/unistyles-inline-style`).

Never flatten a mixed style array or pass an existing Unistyles style into another `StyleSheet.create`. Combining two `unistyles_*` metadata identities triggers a warning loop that can freeze the app.

## Main Gotcha: `contentContainerStyle`

`ScrollView.contentContainerStyle` is not the primary `style` prop Unistyles registers:

- On a remapped RN `ScrollView`, it can paint with the mount-time theme and stay stale after theme switches.
- On third-party scrollers (`BottomSheetScrollView`, `FlashList`), Unistyles drops it on web silently.

Put themed backgrounds and insets on a wrapper `View`, and keep `contentContainerStyle` theme-free.

## `withUnistyles` And The `> *` Child-Selector Leak

On web, `withUnistyles` emits a `.hash > *` rule. If the wrapped style matches a plain `View` style anywhere in the app, both share the same hash and the `> *` rule leaks onto unrelated direct children. Prefer wrapper `View`s over `withUnistyles(ScrollView)`.

## Reanimated `Animated.View` + Dynamic Styles Crashes

Applying Unistyles theme-reactive styles (`StyleSheet.create((theme) => ...)`) directly to `Animated.View` causes `"Unable to find node on an unmounted component"` on theme change because Unistyles C++ and Reanimated both mutate the same native node. Put static positioning in plain RN `StyleSheet.create` on `Animated.View`, and keep dynamic theme-dependent values off it (on a wrapper/child `View`, or inline on a grandfathered `useUnistyles()` site).

## Hidden Sheet Content & Appearance Patching

- `@gorhom/bottom-sheet` can keep hidden headers mounted under the initial adaptive theme, painting stale after async settings load.
- `adaptiveThemes: true` reserves the `light` and `dark` slot names for System (`auto` vs `system` repaints `dark` before enabling adaptive mode). Repainting a slot overwrites font/syntax patches, so write slots before calling `applyAppearance`.
- Patch all registered themes (not only the active one), narrow `t.colorScheme` before spreading, and keep `fontFamily`/`fontSize`/`lineHeight` widened.
- `lineHeight.diff` is for code and diffs only; routing prose through it clips at small code sizes.
- Web numeric appearance tokens bake into generated classes (`AppearanceStyleBoundary` remounts shell chrome). Native updates in place; never put appearance keys above native stacks (Android `FragmentManager` detach crash) or retained panel gesture hosts.

## Patching The Web Runtime

Unistyles web fixes must patch `src`, `lib/module`, and `lib/commonjs` and be registered in `scripts/postinstall-patches.mjs`. Keep both patches:

- Separate media-query lists for `colorScheme` reads (Chromium defers listener events while hidden).
- CSSOM per-rule `#unistyles-web` updates from PR #1354 (`sheet.cssRules`, not `textContent`), included since the upgrade to Unistyles 3.9.1.
