// Run where agent-device reaches an iOS simulator running this checkout with the
// software keyboard enabled:
//   node packages/app/e2e/mobile/appearance-keyboard/ios.mjs <session> <udid> [plugin-url] [app-id]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const [, , session, udid, pluginUrl, appId = "sh.paseo.debug"] = process.argv;
assert(session && udid, "Pass the agent-device session and simulator UDID");

function ad(...args) {
  return execFileSync("agent-device", [args[0], "--session", session, ...args.slice(1)], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function readSnapshot() {
  return JSON.parse(ad("snapshot", "--raw", "--json")).data.nodes;
}

function isTextField(node) {
  return node.type === "TextField" && node.rect;
}

function findKeyboard(nodes) {
  return nodes.find((node) => node.type === "Keyboard" && node.rect && node.rect.height > 0);
}

/**
 * Returns a locator guaranteed to resolve the exact tapped field before and after scrolling.
 * Prefers a unique accessibility identifier, then a unique accessibility label, falling back
 * to a unique non-empty value across all text fields in the hierarchy.
 */
function createUniqueFieldLocator(nodes, target) {
  const allFields = nodes.filter(isTextField);
  if (target.identifier) {
    const id = target.identifier;
    if (allFields.filter((node) => node.identifier === id).length === 1) {
      return (current) => {
        const matches = current.filter((node) => isTextField(node) && node.identifier === id);
        assert.equal(matches.length, 1, `Expected unique TextField with identifier "${id}"`);
        return matches[0];
      };
    }
  }
  if (typeof target.label === "string" && target.label.length > 0) {
    const label = target.label;
    if (allFields.filter((node) => node.label === label).length === 1) {
      return (current) => {
        const matches = current.filter((node) => isTextField(node) && node.label === label);
        assert.equal(matches.length, 1, `Expected unique TextField with label "${label}"`);
        return matches[0];
      };
    }
  }
  const value = target.value;
  assert(
    typeof value === "string" && value.length > 0,
    "Target TextField must have a unique accessibility identifier, label, or non-empty value",
  );
  const valueMatches = allFields.filter((node) => node.value === value);
  assert.equal(
    valueMatches.length,
    1,
    `Target TextField value "${value}" must be unique on the page (found ${valueMatches.length})`,
  );
  return (current) => {
    const matches = current.filter((node) => isTextField(node) && node.value === value);
    assert.equal(matches.length, 1, `Expected unique TextField with value "${value}"`);
    return matches[0];
  };
}

async function waitForNodes(predicate, description, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const nodes = readSnapshot();
    const match = predicate(nodes);
    if (match) return { nodes, match };
    await delay(250);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function waitForSettledFieldAndKeyboard(locateField) {
  let previous;
  let stable = 0;
  let latest;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const nodes = readSnapshot();
    const field = locateField(nodes);
    const keyboard = findKeyboard(nodes);
    latest = { field, keyboard };
    const key =
      field && keyboard
        ? [field.rect.y, field.rect.height, keyboard.rect.y].map(Math.round).join(",")
        : null;
    stable = key && key === previous ? stable + 1 : 0;
    previous = key;
    if (stable >= 3) return latest;
    await delay(200);
  }
  assert.fail(`Field and iOS keyboard did not settle: ${JSON.stringify(latest)}`);
}

function dismissKeyboard() {
  const nodes = readSnapshot();
  const returnKey = nodes.find(
    (node) =>
      node.type === "Button" &&
      (node.identifier === "Return" || node.label === "return" || node.label === "done"),
  );
  if (returnKey) ad("press", `@${returnKey.ref}`);
}

function assertFieldAboveKeyboard(label, { field, keyboard }) {
  const fieldBottom = field.rect.y + field.rect.height;
  const keyboardTop = keyboard.rect.y;
  console.log(JSON.stringify({ label, fieldBottom, keyboardTop, field: field.rect }));
  assert(
    fieldBottom <= keyboardTop,
    `${label} bottom (${fieldBottom}) must sit above the iOS keyboard top (${keyboardTop})`,
  );
}

try {
  ad("open", appId, "paseo://settings/appearance", "--platform", "ios", "--udid", udid);
  const { nodes: appearanceNodes, match: codeFont } = await waitForNodes(
    (nodes) => nodes.find((node) => isTextField(node) && node.label === "Code font family"),
    "Appearance Code font field",
  );
  const locateCodeFont = createUniqueFieldLocator(appearanceNodes, codeFont);
  ad("press", `@${codeFont.ref}`);
  const appearanceResult = await waitForSettledFieldAndKeyboard(locateCodeFont);
  assertFieldAboveKeyboard("Appearance Code font", appearanceResult);
  console.log("PASS: focusing Appearance Code font reveals the field above the iOS keyboard");
  dismissKeyboard();

  if (pluginUrl) {
    ad("open", appId, pluginUrl, "--platform", "ios", "--udid", udid);
    const { nodes: pluginNodes, match: fields } = await waitForNodes((nodes) => {
      const appHeight = nodes.find((node) => node.type === "Application")?.rect?.height ?? 800;
      const visible = nodes.filter(
        (node) =>
          isTextField(node) && node.rect.y > 0 && node.rect.y + node.rect.height < appHeight,
      );
      return visible.length > 0 ? visible : null;
    }, "plugin settings fields");
    const lowest = fields.reduce((a, b) => (b.rect.y > a.rect.y ? b : a));
    const locatePluginField = createUniqueFieldLocator(pluginNodes, lowest);
    ad("press", `@${lowest.ref}`);
    const pluginResult = await waitForSettledFieldAndKeyboard(locatePluginField);
    assertFieldAboveKeyboard(
      `Plugin settings field (${lowest.identifier ?? lowest.value})`,
      pluginResult,
    );
    console.log("PASS: focusing lower plugin settings field reveals it above the iOS keyboard");
    dismissKeyboard();
  }
} finally {
  try {
    dismissKeyboard();
  } catch {
    // Keyboard may already be dismissed.
  }
}
