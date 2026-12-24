// metro.config.cjs picks the React renderer with this and app.config.js records the pick, so a
// diagnostic recording can never claim a renderer the build did not ship.
function allowsReactProfiling(env) {
  return env.PASEO_REACT_PROFILING !== "0";
}

module.exports = { allowsReactProfiling };
