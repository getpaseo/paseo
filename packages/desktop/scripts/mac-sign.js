const { createRequire } = require("node:module");
const path = require("node:path");

const PLUGIN_HELPER_ENTITLEMENTS_PATH = path.resolve(
  __dirname,
  "..",
  "build",
  "entitlements.mac.plugin.plist",
);

const SIGN_RETRY_ATTEMPTS = 4;
const SIGN_RETRY_BASE_DELAY_MS = 5_000;

function isPluginHelperPath(filePath, appPath) {
  const resolvedAppPath = path.resolve(appPath);
  const resolvedFilePath = path.resolve(filePath);
  const relativePath = path.relative(resolvedAppPath, resolvedFilePath);
  const normalizedRelative = relativePath.split(path.sep).join("/");
  const appName = path.basename(resolvedAppPath, ".app");
  const pluginHelperBundle = path.posix.join(
    "Contents",
    "Frameworks",
    `${appName} Helper (Plugin).app`,
  );

  return (
    normalizedRelative === pluginHelperBundle ||
    normalizedRelative.startsWith(`${pluginHelperBundle}/`)
  );
}

function resolveDefaultSignAsync() {
  const electronBuilderPkg = require.resolve("electron-builder/package.json");
  const appBuilderPkg = createRequire(electronBuilderPkg).resolve("app-builder-lib/package.json");
  return createRequire(appBuilderPkg)("@electron/osx-sign").signAsync;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createMacSigner(deps = {}) {
  const getSignAsync = () => deps.signAsync ?? resolveDefaultSignAsync();
  const delay = deps.sleep ?? sleep;
  const maxAttempts = deps.maxAttempts ?? SIGN_RETRY_ATTEMPTS;
  const baseDelayMs = deps.baseDelayMs ?? SIGN_RETRY_BASE_DELAY_MS;
  const pluginEntitlementsPath = deps.pluginEntitlementsPath ?? PLUGIN_HELPER_ENTITLEMENTS_PATH;

  return async function signMacApp(opts) {
    const signOptions =
      opts.platform === "mas"
        ? opts
        : {
            ...opts,
            optionsForFile: (filePath) => {
              const base = opts.optionsForFile ? opts.optionsForFile(filePath) : {};
              if (!isPluginHelperPath(filePath, opts.app)) {
                return base;
              }
              return {
                ...base,
                entitlements: pluginEntitlementsPath,
              };
            },
          };

    const signAsync = getSignAsync();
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
  };
}

const signMacApp = createMacSigner();

module.exports = signMacApp;
module.exports.default = signMacApp;
module.exports.sign = signMacApp;
module.exports.createMacSigner = createMacSigner;
module.exports.PLUGIN_HELPER_ENTITLEMENTS_PATH = PLUGIN_HELPER_ENTITLEMENTS_PATH;
