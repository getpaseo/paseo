import { expect, test } from "vitest";
import { runNativeFixture } from "./native-fixture";

const binary = process.env.PASEO_GPUI_TEST_BINARY;
// The headless test host has no microphone. A host with one sets this to "started".
const expectedCapture = process.env.PASEO_GPUI_TEST_AUDIO_CAPTURE ?? "refused noMicrophone";

test.skipIf(!binary)(
  "the packaged binary registers audio capture and dictation drives it",
  async () => {
    const output = await runNativeFixture(binary!, {
      fixture: "audio-capture-regression.fixture.js",
      name: "audio-capture",
      globals: {},
      completeMarker: "AUDIO_CAPTURE_REGRESSION_COMPLETE",
      failMarker: "AUDIO_CAPTURE_REGRESSION_FAIL",
      timeoutMs: 60_000,
    });
    expect(output).toMatch(
      /AUDIO_CAPTURE_REGRESSION_PASS permission (granted|denied|undetermined)/,
    );
    expect(output).toContain(`AUDIO_CAPTURE_REGRESSION_PASS capture ${expectedCapture}\n`);
  },
  180_000,
);
