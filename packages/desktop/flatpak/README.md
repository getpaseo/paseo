# Unofficial Flatpak of Paseo Desktop

A personal build, not published or supported by the Paseo project.

## This is not sandboxed

The launcher starts the bundled app on the host with `flatpak-spawn --host`, which needs
`--talk-name=org.freedesktop.Flatpak`. Paseo then has the same access as your user, like the AppImage.
It is done this way because Paseo runs your agent CLIs, terminals and git, and tracks its daemon by
process ID. Flatpak here is only the packaging.

Because the app runs on the host, it also relies on the host's system libraries, not the runtime's.

## Build

Needs Node, `flatpak-builder`, and `org.freedesktop.Platform` and `org.freedesktop.Sdk` 25.08.

```bash
npm ci
npm run build:desktop -- --linux dir --x64 --publish never
packages/desktop/flatpak/build.sh
flatpak install --user packages/desktop/flatpak/out/paseo.flatpak
```

## Sync with upstream

```bash
packages/desktop/flatpak/sync.sh          # merge upstream main and rebuild
packages/desktop/flatpak/sync.sh v0.19.1  # or a release tag
flatpak install --user --reinstall packages/desktop/flatpak/out/paseo.flatpak
```

Everything for the Flatpak lives in this directory and no upstream file is edited, so merges are not
expected to conflict. A change to the desktop build output can still break packaging.

## Running beside another Paseo install

By default this build uses `~/.paseo`, like every Paseo desktop install. If another install's daemon
is running there at a different version, this one restarts it, which stops its agents. To keep them
apart, give this one its own home and profile:

```bash
flatpak override --user \
  --env=PASEO_HOME="$HOME/.paseo-flatpak" \
  --env=PASEO_ELECTRON_USER_DATA_DIR="$HOME/.paseo-flatpak/userdata" \
  io.github.bearyjd.Paseo
```

Both daemons default to port 6767. Launch this one once, quit it, then change `daemon.listen` in
`$HOME/.paseo-flatpak/config.json`. Setting `PASEO_LISTEN` did not change the port in testing.

## Known limits

- Close the app from its window. Stopping `flatpak run` or its service did not close the host app.
- Update by rebuilding. The in-app updater skips this package because `APPIMAGE` is not set.
- No AppStream metadata, so it is not ready for a software store.
- Tested only on x86_64 Bazzite.
