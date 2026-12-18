import { describe, expect, it } from "vitest";

const { configureReactNativeFeatureFlags } = require("./with-android-react-native-feature-flags");

// Mirrors the MainApplication.kt that expo-template-bare-minimum generates.
const MAIN_APPLICATION = `package com.helloworld

import android.app.Application
import android.content.res.Configuration

import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint

import expo.modules.ApplicationLifecycleDispatcher

class MainApplication : Application(), ReactApplication {

  override fun onCreate() {
    super.onCreate()
    DefaultNewArchitectureEntryPoint.releaseLevel = ReleaseLevel.STABLE
    loadReactNative(this)
    ApplicationLifecycleDispatcher.onApplicationCreate(this)
  }
}
`;

describe("withAndroidReactNativeFeatureFlags", () => {
  it("overrides the flags after React Native installs its Stable defaults and before the host exists", () => {
    const configured = configureReactNativeFeatureFlags(MAIN_APPLICATION);

    const loadIndex = configured.indexOf("loadReactNative(this)");
    const overrideIndex = configured.indexOf("ReactNativeFeatureFlags.dangerouslyForceOverride(");
    const lifecycleIndex = configured.indexOf("ApplicationLifecycleDispatcher.onApplicationCreate");
    expect(loadIndex).toBeGreaterThan(-1);
    expect(overrideIndex).toBeGreaterThan(loadIndex);
    expect(overrideIndex).toBeLessThan(lifecycleIndex);
  });

  it("keeps the Stable defaults and forces both workaround flags", () => {
    const configured = configureReactNativeFeatureFlags(MAIN_APPLICATION);

    expect(configured).toContain(
      "ReactNativeFeatureFlagsProvider by ReactNativeFeatureFlagsOverrides_RNOSS_Stable_Android()",
    );
    expect(configured).toContain("override fun disableViewPreallocationAndroid(): Boolean = true");
    expect(configured).toContain(
      "override fun disableTextLayoutManagerCacheAndroid(): Boolean = true",
    );
    expect(configured.match(/override fun \w+Android\(/g)).toHaveLength(2);
  });

  it("upgrades the earlier preallocation-only override in place", () => {
    const legacy = `${MAIN_APPLICATION.replace(
      "    loadReactNative(this)\n",
      `    loadReactNative(this)
    // paseo-disable-view-preallocation
    ReactNativeFeatureFlags.dangerouslyForceOverride(
      object : ReactNativeFeatureFlagsProvider by ReactNativeFeatureFlagsOverrides_RNOSS_Stable_Android() {
        override fun disableViewPreallocationAndroid(): Boolean = true
      }
    )
`,
    )}`;
    const configured = configureReactNativeFeatureFlags(legacy);

    expect(configured).toContain("// paseo-react-native-feature-flags");
    expect(configured).not.toContain("// paseo-disable-view-preallocation");
    expect(configured).toContain("override fun disableViewPreallocationAndroid(): Boolean = true");
    expect(configured).toContain(
      "override fun disableTextLayoutManagerCacheAndroid(): Boolean = true",
    );
    expect(configured.match(/dangerouslyForceOverride\(/g)).toHaveLength(1);
    expect(configured.match(/override fun \w+Android\(/g)).toHaveLength(2);
  });

  it("updates an existing marked override when the flag set grows", () => {
    const earlier = configureReactNativeFeatureFlags(MAIN_APPLICATION).replace(
      "    override fun disableTextLayoutManagerCacheAndroid(): Boolean = true\n",
      "",
    );
    const configured = configureReactNativeFeatureFlags(earlier);

    expect(configured).toContain("override fun disableViewPreallocationAndroid(): Boolean = true");
    expect(configured).toContain(
      "override fun disableTextLayoutManagerCacheAndroid(): Boolean = true",
    );
    expect(configured.match(/dangerouslyForceOverride\(/g)).toHaveLength(1);
    expect(configured.match(/override fun \w+Android\(/g)).toHaveLength(2);
  });

  it("imports the feature flag classes it references", () => {
    const configured = configureReactNativeFeatureFlags(MAIN_APPLICATION);

    for (const name of [
      "ReactNativeFeatureFlags",
      "ReactNativeFeatureFlagsProvider",
      "ReactNativeFeatureFlagsOverrides_RNOSS_Stable_Android",
    ]) {
      expect(configured).toContain(`import com.facebook.react.internal.featureflags.${name}\n`);
    }
  });

  it("produces the same file when prebuild runs twice", () => {
    const once = configureReactNativeFeatureFlags(MAIN_APPLICATION);

    expect(configureReactNativeFeatureFlags(once)).toBe(once);
  });

  it("fails loudly when the onCreate anchor is missing", () => {
    const source = MAIN_APPLICATION.replace("loadReactNative(this)", "somethingElse(this)");

    expect(() => configureReactNativeFeatureFlags(source)).toThrow(/loadReactNative/);
  });
});
