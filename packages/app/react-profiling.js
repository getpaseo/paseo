// metro.config.cjs picks the React renderer with these and app.config.js records the pick, so a
// diagnostic recording can never claim a renderer the build did not ship.
function allowsReactProfiling(env) {
  return env.PASEO_REACT_PROFILING !== "0";
}

// Android ships the profiling renderer in watchdog builds only.
function shipsAndroidReactProfiling(env) {
  return env.PASEO_WATCHDOG_BUILD === "1" && allowsReactProfiling(env);
}

module.exports = { allowsReactProfiling, shipsAndroidReactProfiling };
