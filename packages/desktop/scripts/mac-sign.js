const path = require("node:path");

const BUILD_DIR = path.resolve(__dirname, "..", "build");

const DEFAULT_ENTITLEMENTS = Object.freeze({
  app: path.join(BUILD_DIR, "entitlements.mac.plist"),
  inherit: path.join(BUILD_DIR, "entitlements.mac.inherit.plist"),
  pluginHelper: path.join(BUILD_DIR, "entitlements.mac.plugin.plist"),
});

const SIGN_RETRY_ATTEMPTS = 4;
const SIGN_RETRY_BASE_DELAY_MS = 5_000;

function resolveMacEntitlementsForFile(filePath, appPath, entitlements = DEFAULT_ENTITLEMENTS) {
  const resolvedAppPath = path.resolve(appPath);
  const resolvedFilePath = path.resolve(filePath);
  const relativePath = path.relative(resolvedAppPath, resolvedFilePath);
  const normalizedRelative = relativePath.split(path.sep).join("/");
  const appName = path.basename(resolvedAppPath, ".app");

  if (
    normalizedRelative === "" ||
    normalizedRelative === path.posix.join("Contents", "MacOS", appName)
  ) {
    return entitlements.app;
  }

  const pluginHelperBundle = path.posix.join(
    "Contents",
    "Frameworks",
    `${appName} Helper (Plugin).app`,
  );
  if (
    normalizedRelative === pluginHelperBundle ||
    normalizedRelative.startsWith(`${pluginHelperBundle}/`)
  ) {
    return entitlements.pluginHelper;
  }

  return entitlements.inherit;
}

function createMacSignOptions(opts, entitlements = DEFAULT_ENTITLEMENTS) {
  if (opts.platform === "mas") {
    return opts;
  }

  const baseOptionsForFile = opts.optionsForFile;
  return {
    ...opts,
    optionsForFile: (filePath) => {
      const base = baseOptionsForFile ? baseOptionsForFile(filePath) : {};
      return {
        ...base,
        entitlements: resolveMacEntitlementsForFile(filePath, opts.app, entitlements),
      };
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function signMacAppWith(opts, deps = {}) {
  const signAsync = deps.signAsync ?? require("@electron/osx-sign").signAsync;
  const delay = deps.sleep ?? sleep;
  const maxAttempts = deps.maxAttempts ?? SIGN_RETRY_ATTEMPTS;
  const baseDelayMs = deps.baseDelayMs ?? SIGN_RETRY_BASE_DELAY_MS;
  const signOptions = createMacSignOptions(opts, deps.entitlements);

  for (let attempt = 1; ; attempt++) {
    try {
      return await signAsync(signOptions);
    } catch (error) {
      if (attempt >= maxAttempts) {
        throw error;
      }
      await delay(baseDelayMs * attempt);
    }
  }
}

async function signMacApp(opts) {
  return signMacAppWith(opts);
}

module.exports = signMacApp;
module.exports.default = signMacApp;
module.exports.sign = signMacApp;
module.exports.signMacAppWith = signMacAppWith;
module.exports.DEFAULT_ENTITLEMENTS = DEFAULT_ENTITLEMENTS;
module.exports.resolveMacEntitlementsForFile = resolveMacEntitlementsForFile;
module.exports.createMacSignOptions = createMacSignOptions;
