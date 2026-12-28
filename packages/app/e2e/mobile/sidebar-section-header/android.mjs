// A tap on a sidebar section header's label folds the section, like a tap anywhere else on the bar.
// Android ignores `pointerEvents` on a Text, so a label drawn over the bar's press target took the
// touch and dropped it. Open the phone sidebar with Pinned, Workspaces and any Plugins expanded and
// their headers on screen, then run:
// ANDROID_SERIAL=emulator-5554 node packages/app/e2e/mobile/sidebar-section-header/android.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";

const serial = process.env.ANDROID_SERIAL;
assert.ok(serial, "Set ANDROID_SERIAL to the device owned by this test");
const session = process.env.PASEO_DEVICE_SESSION ?? "sidebar-section-header";

// Each header, and a node that is on screen only while its section is open. Plugins shows only
// when a plugin adds sidebar items.
const SECTIONS = [
  { header: "sidebar-plugins-header", body: "sidebar-plugins", optional: true },
  { header: "sidebar-pinned-section-header", body: "sidebar-pinned-list" },
  { header: "sidebar-workspaces-section-header", body: "sidebar-project-list" },
];

const SNAPSHOT_ARGS = [
  "snapshot",
  "--raw",
  "--json",
  "--platform",
  "android",
  "--serial",
  serial,
  "--session",
  session,
];

// A capture now and then holds only the system windows; the next one holds the app.
function snapshot() {
  for (let attempt = 1; ; attempt++) {
    try {
      const output = execFileSync("agent-device", SNAPSHOT_ARGS, {
        encoding: "utf8",
        timeout: 60_000,
      });
      return JSON.parse(output).data.nodes;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}

function rectOf(nodes, identifier) {
  const rect = nodes.find((node) => node.identifier === identifier)?.rect;
  assert.ok(rect, `${identifier} must be on screen`);
  return rect;
}

function isOpen(nodes, section) {
  return nodes.some((node) => node.identifier === section.body);
}

function tap(x, y) {
  execFileSync(
    "adb",
    ["-s", serial, "shell", "input", "tap", String(Math.round(x)), String(Math.round(y))],
    {
      timeout: 10_000,
    },
  );
}

async function expectOpen(section, open, action) {
  for (let attempt = 0; attempt < 10; attempt++) {
    await setTimeout(300);
    if (isOpen(snapshot(), section) === open) return;
  }
  assert.fail(`${action} must ${open ? "open" : "fold"} ${section.header}`);
}

// Where a finger lands on the bar: the middle of the label, and the bar's empty middle.
const TARGETS = {
  label: (nodes, section) => {
    const label = rectOf(nodes, `${section.header}-title`);
    return [label.x + label.width / 2, label.y + label.height / 2];
  },
  "empty area": (nodes, section) => {
    const bar = rectOf(nodes, section.header);
    return [bar.x + bar.width * 0.6, bar.y + bar.height / 2];
  },
};

const initial = snapshot();
const sections = SECTIONS.filter(
  (section) => !section.optional || initial.some((node) => node.identifier === section.header),
);

// Fold every section, then open them again, so each header moves as the ones above it fold.
for (const [target, locate] of Object.entries(TARGETS)) {
  for (const open of [false, true]) {
    for (const section of sections) {
      const nodes = snapshot();
      assert.equal(
        isOpen(nodes, section),
        !open,
        `${section.header} must start ${open ? "folded" : "open"}`,
      );
      const [x, y] = locate(nodes, section);
      tap(x, y);
      await expectOpen(section, open, `A tap on the ${target} of ${section.header}`);
      console.log(`PASS: ${target} tap ${open ? "opens" : "folds"} ${section.header}`);
    }
  }
}
