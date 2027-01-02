# Expo Router

Expo Router and React Navigation fail silently on native when a route is mounted under the wrong layout: white or blank screen, no JS crash.

## Ownership and Startup

- Each layout registers only its direct children. Registering grandchildren logs `[Layout children]: No route named ...` and leaves nested routes without local params.
- Root `/` must redirect to `/h/[serverId]`, never directly to a host leaf. The host layout must mount first so native local params exist.
- Restore chooses the last navigated workspace regardless of connection status; offline hosts stay on the workspace screen.
- Keep non-route files out of `src/app`.

## Error Recovery

Keep `RootErrorBoundary` above `ExpoRoot` in `src/root-app.tsx` and reload to `/new`. Placing it inside the root layout unmounts the navigator; reloading to `/` loops the crash.

## Navigation Traps

- Never use `getId` or `dangerouslySingular` (breaks Android native-stack/Fabric reordering).
- Keep Settings detail routes as separate siblings so `router.dismissTo()` matches distinct route names.
- Keep host routes outside the store-ready protected group so cold deep links survive daemon startup.
- Keep Add host in-place via `useAddHost()`, never an `addHost` query param (retained routes replay it when appearance changes remount content).
- `+native-intent` must intercept pairing and [share intake](share-intake.md) links before the router handles them.
- Repeated global hops must `POP_TO` the mounted host route or Expo Router appends hidden workspace decks. See [retained panel measurement rules](coding-standards.md#retained-panel-measurements).
- Direct `window.history.replaceState` calls must pass `window.history.state` (Expo Router stores the entry id there).
- Hidden host routes retain local params while app-wide routes are foregrounded; active-workspace observers must prefer the pathname except during cold mount (`/`).
- Read required params locally via `useLocalSearchParams()` or host route context, never global search params (retained screens would observe other workspaces' requests).

## Native Stack & Appearance

Use `ThemedStack` for every stack so Android does not flash the light default background across nested-to-parent hops. Navigators must stay outside appearance keys (remounting a stack during an Android `FragmentManager` transaction crashes); pass screens mounting nested navigators in `nestedNavigatorScreens`.

## Cold-Start Regression Check

1. Seed `paseo:last-workspace-route-selection` with `{ serverId, workspaceId }`.
2. Cold-launch native.
3. Confirm a real screen renders and zero `[Layout children]` warnings appear.
