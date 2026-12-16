import { describe, expect, it } from "vitest";

const { configureDisableViewPreallocation } = require("./with-android-disable-view-preallocation");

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

describe("withAndroidDisableViewPreallocation", () => {
  it("overrides the flag after React Native installs its Stable defaults and before the host exists", () => {
    const configured = configureDisableViewPreallocation(MAIN_APPLICATION);

    const loadIndex = configured.indexOf("loadReactNative(this)");
    const overrideIndex = configured.indexOf("ReactNativeFeatureFlags.dangerouslyForceOverride(");
    const lifecycleIndex = configured.indexOf("ApplicationLifecycleDispatcher.onApplicationCreate");
    expect(loadIndex).toBeGreaterThan(-1);
    expect(overrideIndex).toBeGreaterThan(loadIndex);
    expect(overrideIndex).toBeLessThan(lifecycleIndex);
  });

  it("keeps the Stable defaults and only forces preallocation off", () => {
    const configured = configureDisableViewPreallocation(MAIN_APPLICATION);

    expect(configured).toContain(
      "ReactNativeFeatureFlagsProvider by ReactNativeFeatureFlagsOverrides_RNOSS_Stable_Android()",
    );
    expect(configured).toContain("override fun disableViewPreallocationAndroid(): Boolean = true");
    expect(configured.match(/override fun \w+Android\(/g)).toHaveLength(1);
  });

  it("imports the feature flag classes it references", () => {
    const configured = configureDisableViewPreallocation(MAIN_APPLICATION);

    for (const name of [
      "ReactNativeFeatureFlags",
      "ReactNativeFeatureFlagsProvider",
      "ReactNativeFeatureFlagsOverrides_RNOSS_Stable_Android",
    ]) {
      expect(configured).toContain(`import com.facebook.react.internal.featureflags.${name}\n`);
    }
  });

  it("produces the same file when prebuild runs twice", () => {
    const once = configureDisableViewPreallocation(MAIN_APPLICATION);

    expect(configureDisableViewPreallocation(once)).toBe(once);
  });

  it("fails loudly when the onCreate anchor is missing", () => {
    const source = MAIN_APPLICATION.replace("loadReactNative(this)", "somethingElse(this)");

    expect(() => configureDisableViewPreallocation(source)).toThrow(/loadReactNative/);
  });
});
