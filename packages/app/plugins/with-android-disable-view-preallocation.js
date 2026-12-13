const { withMainApplication } = require("expo/config-plugins");

// React Native 0.86.3 preallocates Fabric views on Android before the UI frame
// drains the mount queue. When a view is created in one commit and flattened in
// the next, the drain re-registers its tag with no view behind it. Later child
// removals then crash in SurfaceMountingManager.removeViewAt ("Unable to remove
// a view from a view that is not a ViewGroup", Play fingerprint 103391ea5a).
// See facebook/react-native#60018.
//
// Turn preallocation off. The cost is that view creation moves from the
// preallocation phase into the mount batch.
//
// DefaultNewArchitectureEntryPoint installs the Stable Android flag defaults and
// its loader for custom providers is internal, so force a provider that
// delegates to those same defaults and overrides only this flag. The override
// runs in MainApplication.onCreate, before the lazy reactHost is created and
// before Fabric reads the flag.
//
// Remove this plugin once React Native ships facebook/react-native#60019
// (0.86 pick: reactwg/react-native-releases#1547) and Paseo upgrades to it.
const MARKER = "// paseo-disable-view-preallocation";

const IMPORTS = [
  "com.facebook.react.internal.featureflags.ReactNativeFeatureFlags",
  "com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsOverrides_RNOSS_Stable_Android",
  "com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsProvider",
];

const ANCHOR = /^( *)loadReactNative\(this\)\n/m;

function overrideBlock(indent) {
  return [
    `${indent}${MARKER}`,
    `${indent}ReactNativeFeatureFlags.dangerouslyForceOverride(`,
    `${indent}  object : ReactNativeFeatureFlagsProvider by ReactNativeFeatureFlagsOverrides_RNOSS_Stable_Android() {`,
    `${indent}    override fun disableViewPreallocationAndroid(): Boolean = true`,
    `${indent}  }`,
    `${indent})`,
    "",
  ].join("\n");
}

function configureDisableViewPreallocation(source) {
  if (source.includes(MARKER)) {
    return source;
  }
  if (!ANCHOR.test(source)) {
    throw new Error(
      "withAndroidDisableViewPreallocation could not find loadReactNative(this) in MainApplication.onCreate",
    );
  }
  let contents = source;
  for (const name of IMPORTS) {
    if (!contents.includes(`import ${name}\n`)) {
      contents = contents.replace(/^package .*\n/m, (line) => `${line}\nimport ${name}`);
    }
  }
  return contents.replace(ANCHOR, (line, indent) => `${line}${overrideBlock(indent)}`);
}

function withAndroidDisableViewPreallocation(config) {
  return withMainApplication(config, (modConfig) => {
    if (modConfig.modResults.language !== "kt") {
      throw new Error("withAndroidDisableViewPreallocation expects a Kotlin MainApplication");
    }
    modConfig.modResults.contents = configureDisableViewPreallocation(
      modConfig.modResults.contents,
    );
    return modConfig;
  });
}

module.exports = withAndroidDisableViewPreallocation;
module.exports.configureDisableViewPreallocation = configureDisableViewPreallocation;
