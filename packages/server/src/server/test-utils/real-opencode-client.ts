import pino from "pino";
import { onTestFinished } from "vitest";
import { createRealProviderClient } from "../daemon-e2e/real-provider-test-config.js";

export function createRealOpenCodeTestClient() {
  const client = createRealProviderClient("opencode", pino({ level: "silent" }));
  onTestFinished(() => client.shutdown?.());
  return client;
}
