import { expect, test } from "vitest";
import { runNativeFixture } from "./native-fixture";

const binary = process.env.PASEO_GPUI_TEST_BINARY;

test.skipIf(!binary)(
  "the packaged binary registers @react-native-gpui/system and loads it via the GPUI seam",
  async () => {
    const output = await runNativeFixture(binary!, {
      fixture: "output-mute-regression.fixture.js",
      name: "output-mute",
      globals: {},
      completeMarker: "OUTPUT_MUTE_REGRESSION_COMPLETE",
      failMarker: "OUTPUT_MUTE_REGRESSION_FAIL",
      timeoutMs: 60_000,
    });
    expect(output).toContain("OUTPUT_MUTE_REGRESSION_PASS supported true\n");
    expect(output).toContain("OUTPUT_MUTE_REGRESSION_PASS loader ok\n");
  },
  180_000,
);
