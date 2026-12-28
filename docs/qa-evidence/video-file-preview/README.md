# MP4 file preview

Tested in Chromium 145 on Windows with an isolated development daemon and a generated, silent H.264 MP4 fixture. The installed Paseo daemon and mobile application were not changed.

## Observed behavior

- Opening `demo.MP4` selects the video panel and loads the file through the existing file URL API.
- Playback starts paused. Play, pause, seeking, and fullscreen work. Opening another file pauses the retained or detached video element.
- Invalid MP4 data shows an error with Retry and Download actions. Retrying reports the decoding failure again.
- A file larger than 64 MiB offers Download without requesting the file's bytes for preview.

![MP4 preview](./video-preview.png)

[Playback, seeking, fullscreen, and file switching recording](./playback.webm)

## Validation

```text
node node_modules/vitest/vitest.mjs run packages/app/src/file-panels/catalog.test.ts packages/app/src/i18n/resources.test.ts --bail=1 --maxWorkers=1
Test Files  2 passed (2)
     Tests  70 passed (70)

npm run test:e2e --workspace=@getpaseo/app -- e2e/browser/file-previews.spec.ts --grep MP4
3 passed (59.8s)

npm run typecheck
Passed after building the workspace dependencies, server, and CLI.

npm run lint
Found 0 warnings and 0 errors.
```

The final player styles use explicit absolute-position properties because React Native 0.86 no longer exposes `StyleSheet.absoluteFillObject` in its types. The app typecheck and player lint were rerun after that equivalent style change.

Changed files pass the repository formatting script. A whole-checkout format check flags existing CRLF files produced by this Windows checkout's `core.autocrlf=true`; unrelated files were left unchanged.

## Coverage gaps

iOS, Android, Electron, GPUI, and relay connections were not exercised. Native playback uses `expo-video` 57.0.5 and requires rebuilding the mobile client. GPUI displays the error/download fallback. No transcoding or HTTP media streaming is added; decoding depends on the device, and previews buffer the file before playback.
