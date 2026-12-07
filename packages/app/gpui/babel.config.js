const path = require("node:path");

// One GPUI bundle runs on macOS, Linux and Windows, so `Platform.OS` is the host
// the runtime reports, and @react-native-gpui/core turns Metro's platform
// inlining off. babel-preset-expo still folds `Platform.OS` to the Metro
// platform ("desktop") in release bundles. Plugins visit a node before presets
// do, so skipping it here keeps the runtime read.
function keepRuntimePlatformOS() {
  return {
    name: "paseo-gpui-runtime-platform-os",
    visitor: {
      MemberExpression(memberPath) {
        if (memberPath.matchesPattern("Platform.OS")) memberPath.skip();
      },
    },
  };
}

module.exports = function (api) {
  api.cache(true);
  return {
    presets: [[require.resolve("babel-preset-expo"), { unstable_transformImportMeta: true }]],
    plugins: [
      keepRuntimePlatformOS,
      [require.resolve("./babel-unistyles-plugin"), { root: path.resolve(__dirname, "../src") }],
    ],
  };
};
