import { expect, test } from "vitest";
import { runNativeFixture } from "./native-fixture";

const binary = process.env.PASEO_GPUI_TEST_BINARY;

// On headless Linux Xvfb, run with a window manager (e.g. `openbox`) so focus commands deliver `topFocus`.
test.skipIf(!binary)(
  "Unistyles TextInput.State reports focus only while the input is mounted and visible",
  async () => {
    const output = await runNativeFixture(binary!, {
      fixture: "text-input-state-regression.fixture.js",
      name: "text-input-state",
      globals: {},
      completeMarker: "TEXT_INPUT_STATE_REGRESSION_COMPLETE",
      failMarker: "TEXT_INPUT_STATE_REGRESSION_FAIL",
      timeoutMs: 60_000,
    });
    expect(output).toContain("TEXT_INPUT_STATE_REGRESSION_PASS unfocused");
    expect(output).toContain("TEXT_INPUT_STATE_REGRESSION_PASS focused");
    expect(output).toContain("TEXT_INPUT_STATE_REGRESSION_PASS hidden");
    expect(output).toContain("TEXT_INPUT_STATE_REGRESSION_PASS refocus");
    expect(output).toContain("TEXT_INPUT_STATE_REGRESSION_PASS unmounted");
  },
  180_000,
);
