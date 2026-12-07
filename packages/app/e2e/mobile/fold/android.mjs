// Run a release build with a connected workspace open on a terminal tab and the keyboard hidden.
// ANDROID_SERIAL=emulator-5574 node packages/app/e2e/mobile/fold/android.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const serial = process.env.ANDROID_SERIAL;
assert(serial, "Set ANDROID_SERIAL to a booted Android foldable emulator");
const appId = process.env.PASEO_MOBILE_APP_ID ?? "sh.paseo.debug";
const session = "android-fold";
const artifacts = resolve(".dev/agent-device-artifacts/android-fold");
const env = {
  ...process.env,
  AGENT_DEVICE_STATE_DIR: resolve(".dev/agent-device-android-fold"),
};
mkdirSync(artifacts, { recursive: true });

function run(binary, args) {
  // `dumpsys activity top` in the failure path runs past the 1 MiB default buffer.
  return execFileSync(binary, args, {
    env,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}
function adb(...args) {
  return run("adb", ["-s", serial, ...args]);
}
function ad(...args) {
  return run("agent-device", [...args, "--session", session]);
}
function pid() {
  return adb("shell", "pidof", appId).trim();
}
// Some AVDs show the swipe keyguard after a posture change; without a credential this dismisses it.
function setPosture(id) {
  adb("shell", "cmd", "device_state", "state", id);
  adb("shell", "wm", "dismiss-keyguard");
}
function open() {
  ad("open", appId, "--platform", "android", "--serial", serial, "--no-test-ime");
}
function stateId(name) {
  const states = adb("shell", "cmd", "device_state", "print-states");
  const match = states.match(new RegExp(`identifier=(\\d+), name='${name}'`));
  assert(match, `Emulator must expose the ${name} posture: ${states}`);
  return match[1];
}

async function expectLayout(posture) {
  const compact = posture === "CLOSED";
  const expectedId = compact ? "workspace-tab-switcher-trigger" : "workspace-tabs-scroll";
  const unexpectedId = compact ? "workspace-tabs-scroll" : "workspace-tab-switcher-trigger";
  const deadline = Date.now() + 15_000;
  let nodes = [];
  do {
    let data;
    try {
      ({ data } = JSON.parse(ad("snapshot", "-i", "--json")));
    } catch (error) {
      // During display handoff Android briefly has no capturable app window.
      if (!error.stdout?.includes("insufficient foreground app content")) throw error;
      await delay(200);
      continue;
    }
    assert.equal(data.appBundleId, appId, "Snapshot must belong to Paseo");
    nodes = data.nodes;
    if (
      nodes.some((node) => node.identifier === expectedId) &&
      !nodes.some((node) => node.identifier === unexpectedId)
    ) {
      writeFileSync(resolve(artifacts, `${posture}.json`), JSON.stringify(data, null, 2));
      console.log(`PASS: ${posture} uses ${compact ? "compact" : "wide"} workspace controls`);
      return;
    }
    await delay(200);
  } while (Date.now() < deadline);
  writeFileSync(resolve(artifacts, `${posture}-failure.json`), JSON.stringify(nodes, null, 2));
  writeFileSync(
    resolve(artifacts, "native-failure.txt"),
    adb("shell", "dumpsys", "activity", "top"),
  );
  assert.fail(`${posture}: expected ${expectedId}, without ${unexpectedId}`);
}

async function snapshotNodes() {
  const deadline = Date.now() + 15_000;
  do {
    try {
      const { data } = JSON.parse(ad("snapshot", "-i", "--json"));
      assert.equal(data.appBundleId, appId, "Snapshot must belong to Paseo");
      return data;
    } catch (error) {
      if (!error.stdout?.includes("insufficient foreground app content")) throw error;
      await delay(200);
    }
  } while (Date.now() < deadline);
  assert.fail("No capturable Paseo window");
}

async function expectNodes(name, check) {
  const deadline = Date.now() + 15_000;
  let nodes = [];
  let failure = "";
  do {
    const snapshot = await snapshotNodes();
    nodes = snapshot.nodes;
    failure = check(nodes, snapshot.viewport);
    if (!failure) {
      writeFileSync(resolve(artifacts, `${name}.json`), JSON.stringify(nodes, null, 2));
      console.log(`PASS: ${name}`);
      return;
    }
    await delay(200);
  } while (Date.now() < deadline);
  writeFileSync(resolve(artifacts, `${name}-failure.json`), JSON.stringify(nodes, null, 2));
  assert.fail(`${name}: ${failure}`);
}

const has = (nodes, id) => nodes.some((node) => node.identifier === id);

function hideKeyboard() {
  if (adb("shell", "dumpsys", "input_method").includes("mInputShown=true")) {
    adb("shell", "input", "keyevent", "KEYCODE_BACK");
  }
}

function setRotation(rotation) {
  adb("shell", "settings", "put", "system", "accelerometer_rotation", "0");
  adb("shell", "settings", "put", "system", "user_rotation", String(rotation));
}

const closed = stateId("CLOSED");
const opened = stateId("OPENED");
const halfOpened = stateId("HALF_OPENED");
const initialRotation = adb("shell", "settings", "get", "system", "user_rotation").trim();
const initialAutoRotation = adb(
  "shell",
  "settings",
  "get",
  "system",
  "accelerometer_rotation",
).trim();
const initialState = adb("shell", "cmd", "device_state", "state").match(
  /Committed state: DeviceState\{identifier=(\d+)/,
)?.[1];
assert(initialState, "Could not read the initial fold state");

try {
  setPosture(opened);
  open();
  await expectLayout("OPENED");
  const initialPid = pid();
  for (const [posture, id] of [
    ["CLOSED", closed],
    ["OPENED", opened],
  ]) {
    adb("shell", "input", "keyevent", "KEYCODE_HOME");
    setPosture(id);
    // Resume immediately: waiting for configuration delivery hides the regression.
    open();
    await expectLayout(posture);
    assert.equal(pid(), initialPid, "Fold/resume must preserve the app process");
  }

  // Book: half-opened with a vertical fold puts the sidebar on the leading page and the workspace,
  // too narrow for the full header, on the trailing page. The fold fixes the sidebar width.
  setPosture(halfOpened);
  // A focused terminal opens the keyboard, which covers the sidebar footer.
  hideKeyboard();
  await expectNodes("HALF_OPENED-book", (nodes) => {
    if (!has(nodes, "sidebar-settings")) return "the sidebar is not docked on the leading page";
    if (!has(nodes, "workspace-tab-switcher-trigger"))
      return "the trailing page lacks the compact header";
    if (has(nodes, "left-sidebar-resize-handle")) return "the fold should fix the sidebar width";
    return "";
  });

  // Tabletop: rotated, the fold runs across the window. The terminal key bar rests below it.
  setRotation(1);
  hideKeyboard();
  await expectNodes("HALF_OPENED-tabletop", (nodes, viewport) => {
    const keyBar = nodes.find((node) => node.label === "Esc");
    if (!keyBar?.rect) return "no terminal key bar; open a terminal tab first";
    // Without the tabletop split the key bar sits at the bottom edge, also below the fold.
    const fold = viewport.height / 2;
    const belowFold = keyBar.rect.y - fold;
    return belowFold >= 0 && belowFold < viewport.height / 10
      ? ""
      : `the key bar starts at ${keyBar.rect.y}, not just below the fold at ${fold}`;
  });
  assert.equal(pid(), initialPid, "Half-opened postures must preserve the app process");
} finally {
  adb("shell", "cmd", "device_state", "state", initialState);
  adb("shell", "settings", "put", "system", "user_rotation", initialRotation);
  adb("shell", "settings", "put", "system", "accelerometer_rotation", initialAutoRotation);
  ad("close");
}
