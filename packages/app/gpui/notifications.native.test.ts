import { expect, test } from "vitest";
import { runNativeFixture } from "./native-fixture";

const binary = process.env.PASEO_GPUI_TEST_BINARY;

test.skipIf(!binary)(
  "the native notifications module is registered and callable from JS",
  async () => {
    const output = await runNativeFixture(binary!, {
      fixture: "notifications-regression.fixture.js",
      name: "notifications",
      globals: {},
      completeMarker: "NOTIFICATIONS_REGRESSION_COMPLETE",
      failMarker: "NOTIFICATIONS_REGRESSION_FAIL",
      timeoutMs: 60_000,
    });

    expect(output).toMatch(/NOTIFICATIONS_REGRESSION_PERMISSION (granted|denied|notDetermined)/);
    expect(output).toContain("NOTIFICATIONS_REGRESSION_LISTENING");
    expect(output).toContain("NOTIFICATIONS_REGRESSION_SHOWN");
  },
  180_000,
);
