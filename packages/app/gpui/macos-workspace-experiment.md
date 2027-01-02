# GPUI on macOS: workspace experiment

[Source snapshot and renderer patches](https://github.com/ljho01/paseo/tree/c1d537c087d80077414e9d2b505f2f7484e29bd4/packages/app/gpui/prototype) · [Short recording with a mock agent](https://github.com/ljho01/paseo/blob/c1d537c087d80077414e9d2b505f2f7484e29bd4/packages/app/gpui/prototype/stream.gif)

This experiment started from Paseo’s existing GPUI client at `acc4882f1` on Apple silicon. It keeps the shared React Native screens and uses Fabric and GPUI for the desktop UI. WebKit hosts browser pages and HTML-backed plugin content. The linked code is a historical prototype, not a description of what ships on `main`.

## Three checks worth repeating

**Answer a question while the same turn streams.** Keep the question in the list footer rather than in a recycled row. Select an option, focus the free-text field, and keep typing while tool results arrive and Markdown wraps above it. Check the native input tag, focus and submitted value as well as the pixels. A stable input tag alone won’t catch a frame in which only the card background paints. The recording shows a scripted version of this flow.

**Select text near the top of the pane at 120% zoom.** Put the selection close to the point where the toolbar has to switch sides. Moving the measured view with `top` can change its pixel-rounded height enough to move it back across that threshold. Measuring at a fixed origin and translating the result stopped the oscillation in the [selection toolbar](https://github.com/ljho01/paseo/blob/c1d537c087d80077414e9d2b505f2f7484e29bd4/packages/app/src/plugins/annotations/passage.ts). Check the button hit targets after translating, not only the image.

**Switch between animated browser tabs.** Give each local page a different color and counters for animation frames, pointer events and clicks. Compare the selected tab, the composited pixels and the page whose counter changes. A transparent host kept hidden pages animating at foreground speed. The [WebKit host](https://github.com/ljho01/paseo/blob/c1d537c087d80077414e9d2b505f2f7484e29bd4/packages/paseo-browser/desktop/src/mac/frame.rs) hides parked tabs and wakes them for background commands or captures. An accepted click and a complete pointer sequence are separate assertions.

## Limits

Use isolated app data and a disposable daemon home if you try the snapshot. It depends on the linked renderer changes. The tests did not establish pixel equivalence with Electron or resolve every report of blank browser tabs, missed input or question-card flicker. No other platform was validated for this experiment.
