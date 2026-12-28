# Hover

Track hover on an outer plain `View` with `onPointerEnter`/`onPointerLeave`. Put press handling on a separate inner `Pressable` without `onHoverIn`/`onHoverOut`.

```tsx
<View style={styles.rowContainer} onPointerEnter={handleEnter} onPointerLeave={handleLeave}>
  <Pressable onPress={handlePress} style={styles.row}>
    <RowContent isHovered={isHovered} />
  </Pressable>
</View>
```

`onPointerEnter` and `onPointerLeave` do not bubble, so moving onto descendant pressables does not trigger `pointerleave`.

## Four Failure Modes

1. **Nested `Pressable` hover fights:** putting `onHoverIn`/`onHoverOut` on a `Pressable` that wraps another `Pressable` lets the inner control steal hover and flicker. (Using `Pressable.style={({ hovered }) => ...}` to style only itself is fine.)
2. **Geometry shifts on hover:** changing `width`, `height`, `padding`, `borderWidth`, or mounting siblings moves the target out from under the cursor and loops. Use `opacity` + `pointerEvents` and a fixed `minHeight`.
3. **Revealed content outside the trigger box:** sibling elements outside the outer `View` lose hover as the pointer crosses to them.
4. **Unmounted trigger strands its open menu:** keep a hover-revealed trigger mounted while its portal menu or sheet is open (`useOpenKebabMenuVisibility`).

## Touch Fallback

Use `useRevealsWithoutHover()` (`@/hooks/hover-reveal`), never `isNative`: iPad Safari is `isWeb` without hover, and GPUI is native with a mouse. List row controls (such as ⋮) use `useShowsRowControlsWithoutHover()`.

## Real Gaps With Floating Panels

When revealed content portals into another layer and the user must point at it, use `HoverCard` (`useHoverSafeZone`). It owns the pointer bridge, single-open-card replacement, and keyboard-focus scroll behavior. Do not roll custom gap timers.
