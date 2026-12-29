import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editPersistedConfig, readPersistedConfig } from "@getpaseo/server/configuration";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { editRelayConfig } from "./relay-config.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-relay-config-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("editRelayConfig", () => {
  it("keeps a relay disable that is saved while the daemon is asked about locks", async () => {
    editPersistedConfig(home, "daemon.relay.enabled", { value: true });

    await editRelayConfig({
      field: "daemon.relay.publicEndpoint",
      edit: { value: "wss://relay.example.test" },
      home,
      readLocks: async () => {
        editPersistedConfig(home, "daemon.relay.enabled", { value: false });
        return {};
      },
    });

    expect(readPersistedConfig(home).daemon?.relay).toEqual({
      enabled: false,
      publicEndpoint: "relay.example.test:443",
      publicUseTls: true,
    });
  });
});
