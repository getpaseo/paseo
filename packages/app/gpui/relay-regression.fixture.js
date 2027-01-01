/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppRegistry } from "react-native";
import { HostRuntimeStore } from "../src/runtime/host-runtime";

AppRegistry.registerComponent("Paseo", () => () => null);

// The native test supplies a pairing link and the hostname its daemon reports,
// per daemon, before loading this bundle.
const targets = globalThis.__relayRegressionTargets;

function describe(error) {
  return error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
}

async function waitFor(read, what) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function pair(store, link) {
  // The pairing screen asks the user to confirm a new host; answer as the user does.
  const unsubscribe = store.subscribeHostConfirmation(() => {
    const pending = store.getPendingHostConfirmation();
    if (pending) store.answerHostConfirmation(pending.id, true);
  });
  try {
    return await store.beginLinkPairing().submitExternal(link);
  } finally {
    unsubscribe();
  }
}

async function pingOverRelay(store, serverId) {
  const client = await waitFor(() => store.getClient(serverId), "a connected relay client");
  await client.ping({ timeoutMs: 10_000 });
  return client;
}

async function roundTripCompressedPayload(store, serverId) {
  const client = await waitFor(() => store.getClient(serverId), "a connected relay client");
  const requestId = `deflate-${'{"agent":"demo","text":"repeated relay payload"},'.repeat(5200)}`;
  const pong = await client.ping({ requestId, timeoutMs: 15_000 });
  if (pong.requestId !== requestId) {
    throw new Error(`compressed ping requestId mismatch: got ${pong.requestId.length} chars`);
  }
}

// The app's own E2E switch: boot() loads the saved hosts and stops, instead of
// also probing localhost:6767 (or EXPO_PUBLIC_LOCAL_DAEMON), so the run reaches
// only its fixture daemons whatever is running on the developer's machine.
const E2E_STORAGE_KEY = "@paseo:e2e";

async function verify(name, { link, hostLabel, expectCompression }) {
  await AsyncStorage.setItem(E2E_STORAGE_KEY, "1");
  const store = new HostRuntimeStore();
  await store.boot();
  const outcome = await pair(store, link);
  if (outcome.status !== "connected") throw new Error(`${name}: pairing ended ${outcome.status}`);
  console.log(`RELAY_REGRESSION_PASS ${name} pair`);

  await pingOverRelay(store, outcome.serverId);
  console.log(`RELAY_REGRESSION_PASS ${name} encrypted-round-trip`);

  if (expectCompression) {
    await roundTripCompressedPayload(store, outcome.serverId);
    console.log(`RELAY_REGRESSION_PASS ${name} deflate-raw-round-trip`);
  }

  // A second store reads the saved registry, the way the app does after a restart.
  const restarted = new HostRuntimeStore();
  await restarted.boot();
  const saved = restarted.getHosts().find((host) => host.serverId === outcome.serverId);
  if (!saved || saved.label !== hostLabel) {
    throw new Error(`${name}: saved host missing after restart: ${JSON.stringify(saved)}`);
  }
  await pingOverRelay(restarted, outcome.serverId);
  console.log(`RELAY_REGRESSION_PASS ${name} reconnect`);
}

async function run() {
  for (const [name, target] of Object.entries(targets)) await verify(name, target);
  console.log("RELAY_REGRESSION_COMPLETE");
}

setTimeout(() => {
  run().catch((error) => console.error(`RELAY_REGRESSION_FAIL ${describe(error)}`));
}, 0);
