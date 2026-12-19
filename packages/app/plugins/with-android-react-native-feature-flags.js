const { withMainApplication } = require("expo/config-plugins");

// Override React Native's Android feature flags before the React host exists. Default
// NewArchitectureEntryPoint installs the Stable Android defaults and its loader for custom
// providers is internal, so force a provider that delegates to those same defaults and overrides
// only the flags below. The override runs in MainApplication.onCreate, before the lazy reactHost
// is created and before Fabric reads a flag.
//
// Flags:
//
// - disableViewPreallocationAndroid: React Native 0.86.3 preallocates Fabric views on Android
//   before the UI frame drains the mount queue. When a view is created in one commit and flattened
//   in the next, the drain re-registers its tag with no view behind it. Later child removals then
//   crash in SurfaceMountingManager.removeViewAt ("Unable to remove a view from a view that is not
//   a ViewGroup", Play fingerprint 103391ea5a). See facebook/react-native#60018. Turn preallocation
//   off; view creation moves from the preallocation phase into the mount batch.
//   Remove once React Native ships facebook/react-native#60019 (0.86 pick:
//   reactwg/react-native-releases#1547) and Paseo upgrades to it.
//
// - disableTextLayoutManagerCacheAndroid: Fabric's text measure cache key ignores the theme and
//   system font weight adjustment, so after a light/dark switch Android reuses the pre-switch
//   measured width for the same string. On Xiaomi MiSans the effective glyph width differs between
//   themes, so intrinsic-width single-line Text overflows the cached width and ellipsizes until a
//   cold start clears the cache. See facebook/react-native#59332 and the related measurement
//   default-typeface mismatch in #57950. Disable the cache so a re-layout measures against the
//   current font. The sidebar also sets an explicit fontFamily on text that can clip.
//   Remove once React Native keys the cache by the effective font weight / configuration.
const MARKER = "// paseo-react-native-feature-flags";
const LEGACY_MARKER = "// paseo-disable-view-preallocation";

const IMPORTS = [
  "com.facebook.react.internal.featureflags.ReactNativeFeatureFlags",
  "com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsOverrides_RNOSS_Stable_Android",
  "com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsProvider",
];

const ANCHOR = /^( *)loadReactNative\(this\)\n/m;

const OVERRIDES = [
  "override fun disableViewPreallocationAndroid(): Boolean = true",
  "override fun disableTextLayoutManagerCacheAndroid(): Boolean = true",
];

function overrideBlock(indent) {
  return [
    `${indent}${MARKER}`,
    `${indent}ReactNativeFeatureFlags.dangerouslyForceOverride(`,
    `${indent}  object : ReactNativeFeatureFlagsProvider by ReactNativeFeatureFlagsOverrides_RNOSS_Stable_Android() {`,
    ...OVERRIDES.map((override) => `${indent}    ${override}`),
    `${indent}  }`,
    `${indent})`,
    "",
  ].join("\n");
}

function addImports(source) {
  let contents = source;
  for (const name of IMPORTS) {
    if (!contents.includes(`import ${name}\n`)) {
      contents = contents.replace(/^package .*\n/m, (line) => `${line}\nimport ${name}`);
    }
  }
  return contents;
}

function configureReactNativeFeatureFlags(source) {
  if (source.includes(MARKER)) {
    // Refresh the marked block so a prebuild tree from an earlier flag set picks up new flags.
    const marked = new RegExp(
      `^([ \\t]*)${MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n[\\s\\S]*?^\\1\\)\\n`,
      "m",
    );
    const match = source.match(marked);
    if (!match) {
      throw new Error("withAndroidReactNativeFeatureFlags found a malformed override block");
    }
    return addImports(source.replace(marked, overrideBlock(match[1])));
  }
  if (source.includes(LEGACY_MARKER)) {
    // Upgrade the earlier preallocation-only override in an existing prebuild tree.
    let contents = source.replace(LEGACY_MARKER, MARKER);
    contents = contents.replace(
      /^(\s*)override fun disableViewPreallocationAndroid\(\): Boolean = true$/m,
      (_line, indent) => OVERRIDES.map((override) => `${indent}${override}`).join("\n"),
    );
    return addImports(contents);
  }
  if (!ANCHOR.test(source)) {
    throw new Error(
      "withAndroidReactNativeFeatureFlags could not find loadReactNative(this) in MainApplication.onCreate",
    );
  }
  const contents = addImports(source);
  return contents.replace(ANCHOR, (line, indent) => `${line}${overrideBlock(indent)}`);
}

function withAndroidReactNativeFeatureFlags(config) {
  return withMainApplication(config, (modConfig) => {
    if (modConfig.modResults.language !== "kt") {
      throw new Error("withAndroidReactNativeFeatureFlags expects a Kotlin MainApplication");
    }
    modConfig.modResults.contents = configureReactNativeFeatureFlags(modConfig.modResults.contents);
    return modConfig;
  });
}

module.exports = withAndroidReactNativeFeatureFlags;
module.exports.configureReactNativeFeatureFlags = configureReactNativeFeatureFlags;
