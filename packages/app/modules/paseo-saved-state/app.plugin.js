const { withMainActivity } = require("expo/config-plugins");

const ACTIVITY_CLASS = "class MainActivity : ReactActivity() {";
const DISCARD = "sh.paseo.savedstate.PaseoSavedState.discard(outState)";
// `onCreate(null)` ignores whatever was saved, but Android still parcels the activity's state into
// the binder transaction of `onStop()`, and a large view tree overflows it
// (TransactionTooLargeException). Save nothing.
const OVERRIDE = `
  override fun onSaveInstanceState(outState: android.os.Bundle) {
    super.onSaveInstanceState(outState)
    ${DISCARD}
  }
`;

function configureSavedStateActivity(contents) {
  if (contents.includes(DISCARD)) return contents;
  if (!contents.includes(ACTIVITY_CLASS) || /override fun onSaveInstanceState\(/.test(contents)) {
    throw new Error("Could not discard the saved instance state in MainActivity");
  }
  return contents.replace(ACTIVITY_CLASS, `${ACTIVITY_CLASS}${OVERRIDE}`);
}

module.exports = (config) =>
  withMainActivity(config, (mod) => {
    mod.modResults.contents = configureSavedStateActivity(mod.modResults.contents);
    return mod;
  });
module.exports.configureSavedStateActivity = configureSavedStateActivity;
