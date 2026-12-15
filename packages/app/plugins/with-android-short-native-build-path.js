const { withSettingsGradle } = require("expo/config-plugins");

const MARKER = "// paseo: short native build paths";

// The ninja bundled with CMake 3.22.1 cannot open paths over Windows' 260 character limit, and
// CMake output under node_modules/<library>/android/.cxx passes it.
const OVERRIDE = `
${MARKER}
gradle.beforeProject { project ->
  project.plugins.withId("com.android.base") {
    project.extensions.getByName("androidComponents").finalizeDsl { android ->
      android.externalNativeBuild.cmake.buildStagingDirectory =
          new File(gradle.gradleUserHomeDir, "cxx/" + Integer.toHexString(project.projectDir.path.hashCode()))
    }
  }
}
`;

function configureShortNativeBuildPath(settingsGradle) {
  return settingsGradle.includes(MARKER) ? settingsGradle : settingsGradle + OVERRIDE;
}

function withAndroidShortNativeBuildPath(config) {
  if (process.platform !== "win32") return config;
  return withSettingsGradle(config, (modConfig) => {
    modConfig.modResults.contents = configureShortNativeBuildPath(modConfig.modResults.contents);
    return modConfig;
  });
}

module.exports = withAndroidShortNativeBuildPath;
module.exports.configureShortNativeBuildPath = configureShortNativeBuildPath;
