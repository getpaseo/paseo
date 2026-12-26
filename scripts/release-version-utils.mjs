const versionPattern =
  /^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)(?:-(?<prerelease>[0-9A-Za-z.-]+))?$/;
const sourceTagPattern =
  /^(?:(?:desktop(?:-(?:windows|linux|macos))?|android)-)?v(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

function assertInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
}

const betaPrereleasePattern = /^beta\.(?<beta>\d+)$/;
const nightlyPrereleasePattern = /^nightly\.(?<date>\d{8})\.(?<build>[1-9]\d*)$/;
export const NIGHTLY_VERSION_SOURCE = String.raw`\d+\.\d+\.\d+-nightly\.\d{8}\.[1-9]\d*`;

function parseNightlyPrerelease(prerelease) {
  const groups = prerelease?.match(nightlyPrereleasePattern)?.groups;
  if (!groups) {
    return null;
  }
  return { date: groups.date, build: Number.parseInt(groups.build, 10) };
}

export function parseReleaseVersion(version) {
  const trimmed = version.trim();
  const match = trimmed.match(versionPattern);
  if (!match?.groups) {
    throw new Error(
      `Unsupported release version "${version}". Expected semver like 0.1.41, 0.1.41-beta.1, or 0.1.41-nightly.20261214.1.`,
    );
  }

  const major = Number.parseInt(match.groups.major, 10);
  const minor = Number.parseInt(match.groups.minor, 10);
  const patch = Number.parseInt(match.groups.patch, 10);
  const prerelease = match.groups.prerelease ?? null;
  const betaMatch = prerelease?.match(betaPrereleasePattern) ?? null;
  const betaNumber = betaMatch?.groups?.beta ? Number.parseInt(betaMatch.groups.beta, 10) : null;
  const nightly = parseNightlyPrerelease(prerelease);

  if (prerelease !== null && betaNumber === null && nightly === null) {
    throw new Error(
      `Unsupported release version "${version}". Expected beta prerelease versions like 0.1.41-beta.1 or nightly versions like 0.1.41-nightly.20261214.1.`,
    );
  }

  assertInteger(major, "major version");
  assertInteger(minor, "minor version");
  assertInteger(patch, "patch version");
  if (betaNumber !== null) {
    assertInteger(betaNumber, "beta number");
  }

  return {
    version: trimmed,
    major,
    minor,
    patch,
    prerelease,
    baseVersion: `${major}.${minor}.${patch}`,
    isPrerelease: prerelease !== null,
    isBeta: betaNumber !== null,
    betaNumber,
    isNightly: nightly !== null,
    nightlyDate: nightly?.date ?? null,
    nightlyBuild: nightly?.build ?? null,
  };
}

function comparePrereleaseIdentifiers(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    return Math.sign(Number(left) - Number(right));
  }
  if (leftNumeric !== rightNumeric) {
    return leftNumeric ? -1 : 1;
  }
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/** Semver precedence, the order npm and electron-updater use for the same versions. */
export function compareReleaseVersions(leftVersion, rightVersion) {
  const left = parseReleaseVersion(leftVersion);
  const right = parseReleaseVersion(rightVersion);

  for (const field of ["major", "minor", "patch"]) {
    if (left[field] !== right[field]) {
      return left[field] > right[field] ? 1 : -1;
    }
  }

  if (!left.isPrerelease && !right.isPrerelease) {
    return 0;
  }
  if (!left.isPrerelease) {
    return 1;
  }
  if (!right.isPrerelease) {
    return -1;
  }

  const leftIdentifiers = left.prerelease.split(".");
  const rightIdentifiers = right.prerelease.split(".");
  for (let index = 0; index < Math.min(leftIdentifiers.length, rightIdentifiers.length); index++) {
    const order = comparePrereleaseIdentifiers(leftIdentifiers[index], rightIdentifiers[index]);
    if (order !== 0) {
      return order;
    }
  }
  return Math.sign(leftIdentifiers.length - rightIdentifiers.length);
}

function formatUtcDate(date) {
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}

/**
 * The Nightly built on `date` (UTC) after the stable release `stableVersion`:
 * the next stable patch, the build date, and a daily build number unique across
 * all Nightlies published on that UTC date (so a mid-day Stable bump cannot reset
 * N and collide on mobile build numbers YYYYMMDDNN).
 */
export function computeNightlyVersion({ stableVersion, date, publishedVersions }) {
  const stable = parseReleaseVersion(stableVersion);
  if (stable.isPrerelease) {
    throw new Error(`Nightly versions follow a stable release, not ${stableVersion}.`);
  }

  const baseVersion = formatReleaseVersion({
    major: stable.major,
    minor: stable.minor,
    patch: stable.patch + 1,
  });
  const nightlyDate = formatUtcDate(date);
  const buildsThatDay = publishedVersions
    .map(parseReleaseVersion)
    .filter((published) => published.isNightly && published.nightlyDate === nightlyDate)
    .map((published) => published.nightlyBuild);

  const build = Math.max(0, ...buildsThatDay) + 1;
  return `${baseVersion}-nightly.${nightlyDate}.${build}`;
}

export function formatReleaseVersion({ major, minor, patch, prerelease = null }) {
  assertInteger(major, "major version");
  assertInteger(minor, "minor version");
  assertInteger(patch, "patch version");
  return prerelease ? `${major}.${minor}.${patch}-${prerelease}` : `${major}.${minor}.${patch}`;
}

export function normalizeReleaseTag(rawTag) {
  const trimmed = rawTag.trim().replace(/^refs\/tags\//, "");
  const match = trimmed.match(sourceTagPattern);
  if (!match?.groups?.version) {
    throw new Error(
      `Unsupported release tag "${rawTag}". Expected vX.Y.Z, vX.Y.Z-beta.N, desktop-v..., or android-v...`,
    );
  }
  return `v${match.groups.version}`;
}

export function getReleaseInfoFromSourceTag(sourceTag) {
  const releaseTag = normalizeReleaseTag(sourceTag);
  const parsed = parseReleaseVersion(releaseTag.slice(1));
  if (parsed.isNightly) {
    // Nightlies publish from nightly.yml via --nightly-version; tag-triggered
    // release workflows exclude v*-nightly.*.
    throw new Error(`Nightly version ${parsed.version} is never released from a tag push.`);
  }
  return {
    sourceTag,
    releaseTag,
    version: parsed.version,
    baseVersion: parsed.baseVersion,
    prerelease: parsed.prerelease,
    isPrerelease: parsed.isPrerelease,
    isBeta: parsed.isBeta,
    betaNumber: parsed.betaNumber,
    releaseType: parsed.isPrerelease ? "prerelease" : "release",
    releaseChannel: parsed.isBeta ? "beta" : "latest",
    isSmokeTag: sourceTag.includes("gha-smoke"),
  };
}

export function nightlyReleaseTag(version) {
  const parsed = parseReleaseVersion(String(version).trim().replace(/^v/, ""));
  if (!parsed.isNightly) {
    throw new Error(`${version} is not a Nightly version.`);
  }
  return `v${parsed.version}`;
}

export function isNightlyReleaseTag(tag) {
  const trimmed = String(tag ?? "").trim();
  if (!trimmed.startsWith("v")) {
    return false;
  }
  try {
    return parseReleaseVersion(trimmed.slice(1)).isNightly;
  } catch {
    return false;
  }
}

/**
 * Release metadata for a desktop or Android build of a Nightly, in the exact
 * shape `getReleaseInfoFromSourceTag` gives a tagged release. Each Nightly
 * publishes to its own `v<version>` GitHub prerelease on the `nightly` channel.
 */
export function getNightlyBuildInfo(version) {
  const parsed = parseReleaseVersion(version);
  if (!parsed.isNightly) {
    throw new Error(`${version} is not a Nightly version.`);
  }
  const tag = `v${parsed.version}`;
  return {
    sourceTag: tag,
    releaseTag: tag,
    version: parsed.version,
    baseVersion: parsed.baseVersion,
    prerelease: parsed.prerelease,
    isPrerelease: true,
    isBeta: false,
    betaNumber: null,
    releaseType: "prerelease",
    releaseChannel: "nightly",
    isSmokeTag: false,
  };
}

export function computeNextReleaseVersion(currentVersion, mode) {
  const parsed = parseReleaseVersion(currentVersion);

  if (mode === "patch" || mode === "minor" || mode === "major") {
    if (parsed.isPrerelease) {
      throw new Error(
        `Cannot cut a stable ${mode} release from prerelease version ${currentVersion}. Promote it first.`,
      );
    }
    if (mode === "patch") {
      return formatReleaseVersion({
        major: parsed.major,
        minor: parsed.minor,
        patch: parsed.patch + 1,
      });
    }
    if (mode === "minor") {
      return formatReleaseVersion({
        major: parsed.major,
        minor: parsed.minor + 1,
        patch: 0,
      });
    }
    return formatReleaseVersion({
      major: parsed.major + 1,
      minor: 0,
      patch: 0,
    });
  }

  if (mode === "beta-patch" || mode === "beta-minor" || mode === "beta-major") {
    if (parsed.isPrerelease) {
      throw new Error(
        `Cannot start a new beta line from prerelease version ${currentVersion}. Use beta-next or promote.`,
      );
    }
    if (mode === "beta-patch") {
      return formatReleaseVersion({
        major: parsed.major,
        minor: parsed.minor,
        patch: parsed.patch + 1,
        prerelease: "beta.1",
      });
    }
    if (mode === "beta-minor") {
      return formatReleaseVersion({
        major: parsed.major,
        minor: parsed.minor + 1,
        patch: 0,
        prerelease: "beta.1",
      });
    }
    return formatReleaseVersion({
      major: parsed.major + 1,
      minor: 0,
      patch: 0,
      prerelease: "beta.1",
    });
  }

  if (mode === "beta-next") {
    if (!parsed.isBeta || parsed.betaNumber === null) {
      throw new Error(
        `Cannot advance beta number from ${currentVersion}. Expected a version like 0.1.41-beta.1.`,
      );
    }
    return formatReleaseVersion({
      major: parsed.major,
      minor: parsed.minor,
      patch: parsed.patch,
      prerelease: `beta.${parsed.betaNumber + 1}`,
    });
  }

  if (mode === "promote") {
    if (!parsed.isBeta) {
      throw new Error(
        `Cannot promote ${currentVersion}. Expected a beta version like 0.1.41-beta.1.`,
      );
    }
    return parsed.baseVersion;
  }

  throw new Error(`Unsupported release mode "${mode}".`);
}
