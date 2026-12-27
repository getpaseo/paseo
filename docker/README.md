# Paseo Docker Image

This directory contains the official Paseo daemon image.

The image runs the daemon headless and serves the bundled web UI from the same HTTP origin. Start it, then open the daemon URL in a browser.

```bash
docker run -d --name paseo \
  -p 6767:6767 \
  -e PASEO_PASSWORD=change-me \
  -v "$PWD/paseo-home:/home/paseo" \
  -v "$PWD:/workspace" \
  ghcr.io/getpaseo/paseo:latest
```

Then open `http://localhost:6767`.

The base image does not bundle agent CLIs. Extend it with the agents you use:

```Dockerfile
FROM ghcr.io/getpaseo/paseo:latest

USER root
RUN npm install -g @openai/codex @anthropic-ai/claude-code
```

See the [Docker documentation](https://paseo.sh/docs/server/docker) for Compose, reverse proxy, security, agent authentication, and troubleshooting notes.

## Building locally and publishing

```bash
docker build -f docker/base/Dockerfile -t paseo:local .

# Assert the source tree version while building:
docker build --build-arg PASEO_VERSION=0.1.102 -t paseo:0.1.102 -f docker/base/Dockerfile .
```

The Docker workflow runs non-publishing checks on `main`. Stable `vX.Y.Z` tags publish both the version tag and `latest`. Beta tags publish only the exact prerelease tag and leave `latest` unchanged.

To replace a Docker image in place without triggering desktop, APK, or EAS rebuilds from a `v*` tag push, dispatch the workflow manually from a ref whose `package.json` version matches `paseo_version` (`docker/base/Dockerfile` enforces an exact match):

```bash
gh workflow run docker.yml --ref v0.1.102-beta.1 -f paseo_version=0.1.102-beta.1 -f publish=true
```

Manual publishes require an explicit `paseo_version` and build from the checked-out source tree. For prerelease versions, the workflow publishes only that exact prerelease tag.

The published image is multi-arch (`linux/amd64` and `linux/arm64`). The Dockerfile builds workspace JavaScript once on the build host, then installs and traces the daemon closure per target architecture so native packages (`node-pty`, the sherpa speech runtime) match the image architecture. The runtime stage runs no `npm` command and never contacts the registry.
