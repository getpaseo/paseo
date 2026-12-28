# Browser Capture Harness

The capture harness verifies real-Electron compositor behavior that unit tests cannot see. Artifacts (`results.json` and PNGs) are written to `packages/desktop/capture-harness/out/`.

```bash
npm run capture-harness --workspace=@getpaseo/desktop

# Targeted groups:
npm run build:main --workspace=@getpaseo/desktop
PASEO_CAPTURE_HARNESS_GROUP=automation npm run capture-harness --workspace=@getpaseo/desktop
PASEO_CAPTURE_HARNESS_GROUP=browser-profile npm run capture-harness --workspace=@getpaseo/desktop
PASEO_CAPTURE_HARNESS_GROUP=titlebar-drag npm run capture-harness --workspace=@getpaseo/desktop
```

Build desktop main before `automation` so the production guest preload exists. On macOS, `titlebar-drag` requires Xcode Command Line Tools, Accessibility permission for the terminal, and an idle mouse. The toolbar profile journey runs in [desktop browser regression](testing.md#desktop-browser-regression).

## Compositor invariants

- **Resident `<webview>` parking:** Park with `left:0`, `top:0`, `width:1px`, `height:1px`, `overflow:hidden`, `opacity:1`, and `pointer-events:none`, keeping the guest at its resolved pixel viewport (default `1280x800`). Never use `display:none`, offscreen coordinates, `opacity:0`, or percentage guest sizing. Percentage sizing causes Electron to emit a real `1x1` resize before expanding again.
- **Paint planes:** The permanent browser host and `overlay-root` sit above `#root`, so a `#root` `zIndex` cannot paint over a browser page. App drags crossing a browser pane must hold `suspendBrowserSurfacePointerEvents()` until the drag ends. Activating a presented browser focuses its guest `WebContents` in main so macOS assigns keyboard first-responder ownership.
- **Frame capture and throttling:** Guest pages have a transparent base background, so unpainted pages emit all-transparent frames. Both screenshot paths skip transparent frames and return `screenshot_no_frame` when the 5-second budget expires. A resized resident guest can also leave `capturePage()` pending without recovering. Full-page screenshots stay on CDP with layout metrics and clip.
- **macOS focus policy:** Call `app.setActivationPolicy("accessory")` before creating windows, create windows hidden, and reveal with `showInactive()` on `ready-to-show`. Do not switch to `show()`, `focus()`, or `app.focus()`.

Known open limitation: full-page screenshot repetition is tracked in [#3196](https://github.com/getpaseo/paseo/issues/3196).
