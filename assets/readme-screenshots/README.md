# README screenshots

The images in the repository README and `packages/website/public/hero-mockup.png`, the picture on the website's comparison pages, made from captures of the Mac app and the iOS app. The demo tells the story of the paseo.sh homepage: the homepage is ready to ship, and an agent starts three more agents on two machines.

| Image                  | Shows                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `desktop.png`          | Workspaces by status, an agent chat, the browser, a terminal and Explorer → Changes       |
| `desktop-terminal.png` | An editor, a test run and a dev server in split terminal panes                            |
| `iphone.png`           | Four iPhone 16 Pro Max captures: the workspace list, an agent chat, a diff and a terminal |

`raw/` holds the captures, one file per screen. To drop or reorder a phone, change `PHONES` in `render.mjs` and render again:

```sh
node assets/readme-screenshots/render.mjs
```

The renderer adds the rounded corners, the phone frames and the Mac window buttons. macOS draws those buttons outside the page, so a page capture leaves their place empty.

## Recapture

Use the default theme. System resolves to Pure Black on a dark device. If the Mac runs in light mode, select Pure Black in the app instead of changing the Mac.

1. Build the server stack with `npm run build:server`, then stage the hosts. Wait for `READY`. The path it prints is a file with the host ports and terminal IDs.

   ```sh
   npx tsx assets/readme-screenshots/demo/stage.mts
   ```

   It starts three daemons on ports 7801 to 7803 and the website's dev server on port 3000. The projects are local clones, and pull requests and usage are sample data. The hosts and scripted agents come from [store screenshots](../store-screenshots/README.md).

2. Open a packaged Mac app with its own `--user-data-dir` and a `--remote-debugging-port`. Turn off its built-in daemon and add the three hosts. Group the sidebar by status and open "Paseo homepage".

3. Capture the Mac windows over the debugging port with `Emulation.setDeviceMetricsOverride` at device scale 2: 1760 × 1100 for `desktop`, 1500 × 940 for `desktop-terminal`.
   - **Terminals on a 1x display** draw at double size, because xterm reads the display's real pixel size. Before the page loads, make `ResizeObserver.observe` throw for the `device-pixel-content-box` option, and xterm falls back to the emulated scale.
   - **The browser pane** is a separate page, and the window capture leaves it black. Capture that page at device scale 2 and paste it into the window capture at the pane's position.

4. Capture the phone with the dev client, as described in [store screenshots](../store-screenshots/README.md#recapture), at `--pixel-density 3`. Run Metro in development mode, because the dev client's Tools button and error toasts can be dismissed there.

5. Capture the Mac terminals before the phone terminal. A terminal takes the size of the client that opened it last, so run its commands again after you switch. Vitest prints the checkout path at the top of a run; use `--reporter=verbose` on the phone so the path scrolls off.

Before you commit, open every image at full size. Check that no real host, account, path or development control is visible.
