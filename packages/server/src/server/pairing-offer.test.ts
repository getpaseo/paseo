import { describe, expect, test } from "vitest";

import { ConnectionOfferSchema } from "@getpaseo/protocol/connection-offer";
import { createTempDir } from "../test-utils/temp-dir.js";
import { generateLocalPairingOffer } from "./pairing-offer.js";

async function offeredRelay(
  settings: Omit<Parameters<typeof generateLocalPairingOffer>[0], "paseoHome">,
) {
  const paseoHome = await createTempDir("paseo-pairing-offer-");
  const { url } = await generateLocalPairingOffer({
    ...settings,
    paseoHome,
    relayEnabled: true,
    includeQr: false,
  });
  const encoded = new URL(url!).hash.split("offer=")[1]!;
  return ConnectionOfferSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString()))
    .relay;
}

describe("the relay in a pairing offer", () => {
  test("is the hosted relay over TLS by default", async () => {
    expect(await offeredRelay({})).toEqual({ endpoint: "relay.paseo.sh:443", useTls: true });
  });

  test.each([
    ["relay.example.test:443", true],
    ["relay.example.test:8080", false],
  ])("infers TLS for the custom relay %j", async (relayEndpoint, useTls) => {
    expect(await offeredRelay({ relayEndpoint })).toEqual({ endpoint: relayEndpoint, useTls });
  });

  test("is the public address when the daemon reaches the relay another way", async () => {
    expect(
      await offeredRelay({
        relayEndpoint: "relay:8080",
        relayPublicEndpoint: "wss://relay.example.test",
      }),
    ).toEqual({ endpoint: "relay.example.test:443", useTls: true });
  });
});
