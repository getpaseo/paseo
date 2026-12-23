import { expect, test } from "vitest";
import { startRelayFixture } from "./relay-fixture";
import { runNativeFixture } from "./native-fixture";

const binary = process.env.PASEO_GPUI_TEST_BINARY;

// Pairs through the app's HostRuntimeStore in the compiled GPUI binary (V8),
// against daemons that negotiate each endpoint security mode.
test.skipIf(!binary)(
  "pairing links pair, round-trip encrypted frames and reconnect on the V8 runtime",
  async () => {
    const daemons = {
      protected: await startRelayFixture({
        serverId: "srv_gpui_protected",
        hostname: "gpui-protected-fixture",
        security: "protected",
      }),
      legacy: await startRelayFixture({
        serverId: "srv_gpui_legacy",
        hostname: "gpui-legacy-fixture",
        security: "legacy",
      }),
    };
    try {
      const output = await runNativeFixture(binary!, {
        fixture: "relay-regression.fixture.js",
        name: "relay",
        globals: {
          __relayRegressionTargets: {
            protected: { link: daemons.protected.link, hostLabel: daemons.protected.hostLabel },
            legacy: { link: daemons.legacy.link, hostLabel: daemons.legacy.hostLabel },
          },
        },
        completeMarker: "RELAY_REGRESSION_COMPLETE",
        failMarker: "RELAY_REGRESSION_FAIL",
        timeoutMs: 90_000,
      });
      for (const mode of ["protected", "legacy"]) {
        for (const stage of ["pair", "encrypted-round-trip", "reconnect"]) {
          expect(output).toContain(`RELAY_REGRESSION_PASS ${mode} ${stage}`);
        }
      }
      for (const daemon of Object.values(daemons)) {
        expect(daemon.decryptedFromClient).toContainEqual(
          expect.objectContaining({
            type: "session",
            message: expect.objectContaining({ type: "ping" }),
          }),
        );
      }
    } finally {
      await Promise.all(Object.values(daemons).map((daemon) => daemon.close()));
    }
  },
  480_000,
);
