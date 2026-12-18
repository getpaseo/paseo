import { describe, expect, it } from "vitest";

const { configureSavedStateActivity } = require("./app.plugin");

const DISCARD = "sh.paseo.savedstate.PaseoSavedState.discard(outState)";

describe("Android saved instance state", () => {
  it("discards the state the activity saves after the framework writes it", () => {
    const source = "class MainActivity : ReactActivity() {\n}";
    const result = configureSavedStateActivity(source);
    expect(result).toContain(`super.onSaveInstanceState(outState)\n    ${DISCARD}`);
    expect(configureSavedStateActivity(result)).toBe(result);
  });

  it("fails prebuild when the template no longer has a place for the override", () => {
    expect(() => configureSavedStateActivity("changed template")).toThrow(
      "Could not discard the saved instance state",
    );
  });

  it("fails prebuild rather than replace another plugin's save handler", () => {
    const source =
      "class MainActivity : ReactActivity() {\n  override fun onSaveInstanceState(outState: Bundle) {}\n}";
    expect(() => configureSavedStateActivity(source)).toThrow(
      "Could not discard the saved instance state",
    );
  });
});
