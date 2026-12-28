const { AndroidConfig, withAndroidStyles } = require("expo/config-plugins");

// With 3-button navigation, Android paints a semi-opaque band behind the buttons unless the
// theme opts out. Screens draw edge to edge and fade their own content into the bottom edge
// (the phone sidebar's controls start their scrim at the screen's edge), so the band would sit
// on top of that. React Native's edge-to-edge setup reads the platform attribute;
// react-native-edge-to-edge's SystemBars reads its own attribute of the same name.
const CONTRAST_ATTRIBUTES = [
  "android:enforceNavigationBarContrast",
  "enforceNavigationBarContrast",
];

function withAndroidTransparentNavigationBar(config) {
  return withAndroidStyles(config, (modConfig) => {
    for (const name of CONTRAST_ATTRIBUTES) {
      modConfig.modResults = AndroidConfig.Styles.assignStylesValue(modConfig.modResults, {
        add: true,
        parent: AndroidConfig.Styles.getAppThemeGroup(),
        name,
        value: "false",
      });
    }
    return modConfig;
  });
}

module.exports = withAndroidTransparentNavigationBar;
