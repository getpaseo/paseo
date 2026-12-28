# Release

All workspaces share one version and release together. Normal PRs merge into `main` at any time; each release builds in a short-lived release workspace.

## Two steps and safety boundaries

1. **Preparation** (reversible, on `release/vX.Y.Z` or `release/vX.Y.Z-beta.N`): resolve base and inventory, classify patch or minor, draft and approve changelogs, run the stable sanity check, run `npm run release:prep:<mode>`, push the release branch, open the unmerged reconcile PR, wait for `CI` and `Desktop Packages` on the release branch (never `main` CI), and complete [pre-release dependency checks](#pre-release-dependency-checks).
2. **Ship** (after explicit user approval): run `npm run release:push` to tag and push, merge the green reconcile PR after verifying it against the tag, and create the release heartbeat to track every gate to completion.

Rules for both steps:

- Last-minute changes always need approval.
- Never bundle code changes into changelog or release commits.
- Never move or force-push a `v*` tag, and never bump the version to retry a failed build.
- Never select a major version autonomously.

npm dist-tags are independent pointers:

- Stable publishes to `latest`.
- Nightly publishes to `nightly`.
- `beta` stays at the last beta it pointed to. `NPM Release` skips beta tags, `--beta` is retired in `scripts/publish-release-packages.mjs`, and stable releases do not move `beta`.

## Release base and source

| Release                                                  | Base                                                     | Changes on top               |
| -------------------------------------------------------- | -------------------------------------------------------- | ---------------------------- |
| Starting release: first beta of a line, or direct stable | `origin/main`, captured once                             | None                         |
| Follow-up beta                                           | Selected published beta tag, normally the series' latest | Approved commits from `main` |
| Promotion                                                | The beta tag being promoted                              | None by default              |
| Stable hotfix                                            | The latest appropriate stable tag                        | Approved commits from `main` |

1. Fetch `origin` with tags, create a Paseo worktree on `release/vX.Y.Z` (or `release/vX.Y.Z-beta.N`), and cherry-pick approved commits in `main` order with `git cherry-pick -x`.
2. When starting from an older tag, verify `.github/workflows/npm-release.yml` exists (`git cat-file -e HEAD:.github/workflows/npm-release.yml`); cherry-pick release tooling from `main` if missing.
3. Commit approved `CHANGELOG.md`, `CHANGELOG.zh-CN.md`, and any requested ACP catalog update (`npm run acp:version-drift:update`), run `format`/`lint`/`typecheck`, then run `npm run release:prep:<mode>` (updates `package-lock.json` and `nix/npm-deps.hash` check runs in `CI`).
4. Push `release/*` before tagging so `npm run release:push` does not trigger a second branch CI run.
5. Right after pushing `release/*`, branch `reconcile/vX.Y.Z` (or `-beta.N`) from current `origin/main` (not from `release/*`, because `scripts/reconcile-release.mjs` edits the current checkout) and open the unmerged reconcile PR using `npm run release:reconcile -- --ref origin/release/...`. At Ship, re-run with `--tag vX.Y.Z` after `release:push`; if `git status` is clean, merge in parallel with `NPM Release` and tag builds.

**Hotfix version collision:** If a stable hotfix takes the version a patch beta line would promote to (for example `0.13.3` ships while `0.13.3-beta.2` soaks), continue the beta line on `0.13.4-beta.1` from the tested beta tag. Run `npm run release:check`, bump with `npm version 0.13.4-beta.1 --include-workspace-root --no-git-tag-version`, commit `chore(release): cut 0.13.4-beta.1`, push for CI, and ship with `npm run release:push`.

## Nightly

`.github/workflows/nightly.yml` builds `main` at 22:00 UTC (05:00 ICT) and publishes desktop, npm (`nightly` dist-tag), Android APK, GPUI experimental, and iOS TestFlight.

- **Off until enabled:** The workflow runs only when repo variable `NIGHTLY_PUBLISH` is `true`. Use `dry_run` to plan without building.
- **Unchanged days:** Skips publishing when the newest Nightly already matches `main`'s commit. If `pendingPlatforms.ios` is set, a quiet-day run still calls App Store Connect (`check_only=true`) to backfill approved builds.
- **Tag isolation:** Version is next Stable patch plus `-nightly.YYYYMMDD.N`. Every `v*` release workflow excludes `!v*-nightly.*`, so Nightly tags never start production workflows.
- **Atomic Electron promotion:** Draft promotes to a published prerelease only when macOS, Windows, and Linux and their `nightly*.yml` manifests are all present. Failures in GPUI, Android, iOS, or npm never block Electron publication.
- **Android Nightly:** Uses `nightly-apk` (`sh.paseo.nightly`, secret `GOOGLE_SERVICES_FILE_NIGHTLY`), side-by-side with Stable `sh.paseo`.
- **iOS Nightly:** `packages/app/.eas/workflows/nightly-ios.yml` uses `nightly-ios` (`sh.paseo`), pinned marketing version `0.999.0` (reserved minor `999`, blocked from App Store review), and build `YYYYMMDDNN`, distributing to `Paseo Beta`.
  - If a retry targets a build already uploaded as `PROCESSING` or `VALID`, `distribute_existing_nightly_build` distributes it instead of rebuilding (`ITMS-90189`). Commits predating that helper still run the old preflight.
  - Builds queued for Beta App Review sit under `pendingPlatforms.ios` and count as zero exposure until approved.
  - If a `0.999.0` build sticks in `WAITING_FOR_REVIEW`, dispatch `nightly-ios.yml` with `replace_pending_review=true`.
- **Retry and provenance:** Dispatch with `retry_version` to finish missing platforms (reuses artifacts for 7 days; otherwise rebuilds while `main` stays on that commit). Each build fails if its commit does not match the Nightly commit.
- **Linux AppImage and pruning:** Linux keeps the unversioned `Paseo-x86_64.AppImage` so `electron-updater` preserves shortcuts and symlinks. `scripts/nightly-publish.mjs` prunes Nightly releases beyond the newest **5** to leave at least 5 of the 10 slots in GitHub's `releases.atom` feed open.
- **GPUI Native (experimental):** `gpui-macos` and `gpui-linux` upload into the same `v<version>` prerelease; failures never block Electron.

For the morning Stable decision, inspect `nightly.json` on the newest published Nightly for `platforms.<platform>.availableAt` (treat ~2-3 days on affected platforms as useful evidence; `pendingPlatforms.ios` counts as zero).

## Beta flow

Use the Beta flow only when you need a manual prerelease desktop or Android APK build before promoting to Stable. Early iOS builds ship through [Nightly](#nightly); manual `Release iOS Beta` is retired.

```bash
# 1. Preparation on release/vX.Y.Z-beta.N:
npm run release:prep:beta:patch  # or :minor, or :next

# 2. Push branch and open unmerged reconcile/vX.Y.Z-beta.N PR; wait for CI + Desktop Packages.
git push -u origin HEAD

# 3. After go-ahead:
npm run release:push

# Promote after soak (default 24h; no changes from main) on release/vX.Y.Z:
npm run release:prep:promote
git push -u origin HEAD
# Wait for CI + Desktop Packages, then:
npm run release:push
```

- Betas publish no npm packages (`NPM Release` skips beta tags).
- Betas still publish `beta*.yml` manifests so pre-Nightly desktop builds set to Beta do not fail update checks.
- A beta series keeps one changelog entry; each beta rewrites it in place, and promotion renames it to the stable heading.
- Require both restricted and unrestricted Linux user-namespace smokes ([packaged desktop smoke](testing.md#packaged-desktop-smoke)) before shipping.

## Staged rollout and incidents

Stable desktop updates decide locally from `releaseDate` and `rolloutHours` in the manifests:

| Stage          | Rule                                                                                                  |
| -------------- | ----------------------------------------------------------------------------------------------------- |
| Canary         | First 8 hours (or half of `rolloutHours` if under 16): 5% admitted.                                   |
| Ramp           | From canary end to `rolloutHours` (18 default on tag push): linear 5% to 100%.                        |
| Check interval | At most once every 6 hours.                                                                           |
| Cooldown       | 24 hours after an update, skip paced releases.                                                        |
| Staged update  | Keep a downloaded update and skip a following paced patch release. Minor/major releases end the hold. |

- **Emergency flip (`rollout_hours=0`):** Wait for `finalize-rollout` to publish first (a draft has no tag, so early dispatch fails with `release not found`), then run:
  ```bash
  gh workflow run desktop-rollout.yml -f tag=vX.Y.Z -f rollout_hours=0
  ```
- **Slow down in place:** `gh workflow run desktop-rollout.yml -f tag=vX.Y.Z -f rollout_hours=72` preserves `releaseDate` (does not halt canary).
- **Halt a bad release:** Mark the last good release as latest (`gh release edit vX.Y.Z --latest`). Never rely on downgrades (`allowDowngrade` is `false`).
- **Fix a bad release:** Halt, ship the next patch, confirm `releases/latest` points to the fix, and **immediately flip the fix to `rollout_hours=0`**. Leaving a fix paced leaves affected installs stuck in their 24-hour cooldown or holding the bad staged update.
- **macOS system floor:** Keep `packages/desktop/electron-builder.yml` (`LSMinimumSystemVersion`, macOS marketing version `13`) and `scripts/merge-mac-manifest.mjs` (`minimumSystemVersion`, Darwin kernel version `22`) aligned. Do not copy the macOS version into the update manifest.

## Mobile builds (EAS)

Stable tags trigger `Release Mobile` (`packages/app/.eas/workflows/release-mobile.yml`) via the EAS GitHub app; there is no mobile-release workflow in `.github/workflows`. Check progress from `packages/app/` with `npx eas workflow:runs --json` and `npx eas workflow:logs <job-id> --all-steps --non-interactive`.

- **Green `submit_ios_for_review` trap:** When an earlier version is already in Apple's queue, `submit_review` leaves it untouched, logs `IOS_REVIEW_SKIPPED`, and exits `0`. Always read the log on green runs and report both versions to the maintainer.
- **Review recovery:** Use `npx eas workflow:run ios-review-status.yml`, `resubmit-ios-review.yml` (pass `replace_in_review=true` to replace an urgent hotfix), or `cancel-ios-review.yml -F expected_version=X.Y.Z`.

### Store screenshots

Committed exports live under `assets/store-screenshots/output/` (see [its README](../assets/store-screenshots/README.md)).

- **App Store:** On `appStoreVersions ... is not in valid state`, fastlane hides the reason. Read `meta.associatedErrors` via `POST /v1/reviewSubmissionItems` (commonly a new required age-rating question such as `socialMedia`).
- **Google Play:** Uses `GOOGLE_PLAY_JSON_KEY` in the EAS `production` environment (separate from Expo's `eas submit` key, requires **Manage store presence**). Fastlane stages only `en-US` because Play rejects F-Droid locales such as `ja` and fails the entire edit.
- **F-Droid:** Shares Google Play's images through symlinks rewritten by `render.mjs`.

## Fixing a failed release build

- **Docker-only retries:** Never push or force-push a `v*` tag (it rebuilds desktop, APK, and EAS). Dispatch `docker.yml` manually from a ref whose `package.json` matches `paseo_version`; see [docker/README.md](../docker/README.md#building-locally-and-publishing).
- **Non-Docker retries:** Force-move the target retry tag onto the fixed commit: `desktop-vX.Y.Z`, `desktop-macos-vX.Y.Z`, `desktop-linux-vX.Y.Z`, `desktop-windows-vX.Y.Z`, or `android-vX.Y.Z`.
- **NPM Release failures:** Fix the cause and rerun on the same tag. Do not move the `v*` tag; `scripts/publish-release-packages.mjs` skips already-visible versions.
- **Manual draft publish:** Editing `--draft=false` directly bypasses updater-manifest guarantees; use only when the release is intentionally unavailable to desktop updaters.

## Changelog contract and policy

- **Strict heading format:** `## X.Y.Z - YYYY-MM-DD` or `## X.Y.Z-beta.N - YYYY-MM-DD` (no `v`, no extra text). `Release Notes Sync` matches this line verbatim.
- **What's new parser contract:** `CHANGELOG.md` is a shipped product surface parsed by installed apps (`html: false`). Only `##` (release) and `###` (section) are fixed heading levels. Keep raw HTML out of entries; change structure rules in `scripts/test-support/changelog-structure.json` first.
- **Chinese translation:** `CHANGELOG.zh-CN.md` must match the English heading verbatim (version and date) or the website shows English. Follow [i18n.md#chinese-style](i18n.md#chinese-style). CI fails on missing current translations.
- **Source and attribution:** Read every PR description and linked issue in the release range (never commit subjects alone). Credit commit authors via `gh pr view N --json commits --jq '[.commits[].authors[].login] | unique | .[]'`, not the PR opener. Skip `@boudra`.
- **Highlights and bullets:** Order sections `Breaking`, `Security`, `Added`, `Improved`, `Changed`, `Plugins`, `Fixed`. Rank highlights across four groups: (1) new capabilities, (2) everyday improvements, (3) audience-specific changes, (4) small conveniences and rare fixes. Section bullets stay one line, one change, no trailing periods, no setup instructions or hedges.
- **Scope:** Every entry (beta, promotion, direct stable) covers `previous stable -> release source`.

## Pre-release dependency checks

Run on Linux x64 against the release commit before shipping beta or stable:

1. Review version, URL, and integrity changes in `git diff <previous-release-tag> HEAD -- package-lock.json`.
2. Run `npm ci` and `npm audit signatures`. See [Dependency signature audit](development.md#dependency-signature-audit) for `EMISSINGSIGNATUREKEY` cache failures.

## Pre-release sanity check

For **stable** releases only, inspect `git diff <latest-release-tag>..<release-source-sha>` for breaking wire-contract changes, old-app-to-new-daemon compatibility, and regressions. Surface findings to the user before shipping.

## Completion checklist

Create a release heartbeat via `create_heartbeat` immediately after `npm run release:push` and delete it (plus `origin/release/...`) only after every applicable item passes.

### Beta release

- [ ] Base and approved inventory match [Release base and source](#release-base-and-source); patch/minor version approved
- [ ] Every PR and linked issue in the range read; single `## X.Y.Z-beta.N - YYYY-MM-DD` entry and `CHANGELOG.zh-CN.md` approved and committed
- [ ] `npm run release:prep:beta:patch` / `:minor` / `:next` committed on `release/vX.Y.Z-beta.N`; branch passed `CI` and `Desktop Packages`; unmerged reconcile PR opened; pre-release dependency checks passed
- [ ] After go-ahead, `npm run release:push` pushed `vX.Y.Z-beta.N`; reconcile PR checked against tag and merged; heartbeat created
- [ ] `Desktop Release`, `Android APK Release`, `Docker` (versioned beta tag only, `latest` unchanged), and `Release Notes Sync` are green
- [ ] GitHub prerelease is published with changelog body, macOS/Linux/Windows/APK assets, and `beta-mac.yml`, `beta-linux.yml`, `beta.yml`
- [ ] `origin/release/vX.Y.Z-beta.N` and release heartbeat deleted

### Stable release (or promotion)

- [ ] Pre-release sanity check completed and findings surfaced; patch/minor version and base/inventory approved (promotions ship soaked beta unchanged unless overridden)
- [ ] Every PR and linked issue in the range read; strict `## X.Y.Z - YYYY-MM-DD` entry and `CHANGELOG.zh-CN.md` committed; `format`, `lint`, and `typecheck` green on clean tree
- [ ] `npm run release:prep:patch` / `:minor` / `:promote` committed on `release/vX.Y.Z`; branch passed `CI` and `Desktop Packages`; unmerged reconcile PR opened; pre-release dependency checks passed
- [ ] After go-ahead, `npm run release:push` pushed `vX.Y.Z`; reconcile PR (with F-Droid changelogs) checked against tag and merged; heartbeat created
- [ ] All seven `@getpaseo/*` npm packages show `latest` at the new stable (`beta` stays untouched; npm Beta publication is retired)
- [ ] `Desktop Release`, `Android APK Release`, `Docker` (versioned and `latest`), `Release Notes Sync`, `Deploy App`, and `Deploy Website` are green
- [ ] GitHub Release is published with changelog body, macOS/Linux/Windows/APK assets, `latest-mac.yml` (with current `minimumSystemVersion`), `latest-linux.yml`, and `latest.yml`
- [ ] EAS `Release Mobile` is green (`build_ios`, `distribute_ios`, `submit_ios_for_review` checked for `IOS_REVIEW_SKIPPED`, `build_android`, `submit_android`, `upload_android_screenshots`)
- [ ] `origin/release/vX.Y.Z` and release heartbeat deleted
