import { expect, test } from "vitest";
import { runNativeFixture } from "./native-fixture";

const binary = process.env.PASEO_GPUI_TEST_BINARY;

test.skipIf(!binary)(
  "the native notifications module works through the app's GPUI binding",
  async () => {
    const output = await runNativeFixture(binary!, {
      fixture: "notifications-regression.fixture.js",
      name: "notifications",
      globals: {},
      completeMarker: "NOTIFICATIONS_REGRESSION_COMPLETE",
      failMarker: "NOTIFICATIONS_REGRESSION_FAIL",
      timeoutMs: 60_000,
    });

    const permission = output.match(/NOTIFICATIONS_REGRESSION_PERMISSION (true|false)/)?.[1];
    // Linux and Windows always grant permission, so a send there must reach the system. On macOS
    // the user controls permission, and a notification is shown exactly when it is granted.
    if (process.platform !== "darwin") {
      expect(output).toContain("NOTIFICATIONS_REGRESSION_PERMISSION true");
    }
    expect(permission).toBeDefined();
    expect(output).toContain("NOTIFICATIONS_REGRESSION_LISTENING");
    expect(output).toContain(`NOTIFICATIONS_REGRESSION_SENT ${permission}`);
  },
  180_000,
);
