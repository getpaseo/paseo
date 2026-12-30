import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const state = process.env.WEBSITE_E2E_PERSIST_PATH;
if (!state) throw new Error("WEBSITE_E2E_PERSIST_PATH is required");
// Keep these local test records fresh for a full test run, even after the normal cache TTL.
const fixtureTimestamp = Date.now() + 24 * 60 * 60 * 1000;
const contributors = JSON.parse(
  readFileSync(new URL("./contributors.fixture.json", import.meta.url), "utf8"),
);
const NIGHTLY_VERSION = "0.15.1-nightly.20260101.1";
// Keys and shapes must match the loaders, or the homepage asks the live GitHub API instead.
const entries = [
  { key: "github-stars:v1", value: "12.3k" },
  { key: "github-contributors:v1", value: contributors },
  {
    key: "github-release:v6",
    value: {
      stable: {
        version: "0.15.0",
        linuxAppImageAsset: "Paseo-x86_64.AppImage",
        windowsX64Asset: "Paseo-Setup-0.15.0-x64.exe",
        windowsArm64Asset: "Paseo-Setup-0.15.0-arm64.exe",
      },
      nightly: {
        newest: NIGHTLY_VERSION,
        macos: NIGHTLY_VERSION,
        windows: NIGHTLY_VERSION,
        linux: NIGHTLY_VERSION,
        npm: NIGHTLY_VERSION,
        android: NIGHTLY_VERSION,
        ios: NIGHTLY_VERSION,
        gpuiMacos: NIGHTLY_VERSION,
        gpuiLinux: NIGHTLY_VERSION,
      },
    },
  },
];
mkdirSync(state, { recursive: true });
const file = path.join(state, "fixtures.json");
writeFileSync(
  file,
  JSON.stringify(
    entries.map(({ key, value }) => ({
      key,
      value: JSON.stringify({ fetchedAt: fixtureTimestamp, value }),
    })),
  ),
);
execFileSync(
  process.execPath,
  [
    path.join(
      path.dirname(createRequire(import.meta.url).resolve("wrangler/package.json")),
      "bin/wrangler.js",
    ),
    "kv",
    "bulk",
    "put",
    file,
    "--binding",
    "WEBSITE_CACHE",
    "--local",
    "--persist-to",
    state,
  ],
  { stdio: "inherit" },
);
