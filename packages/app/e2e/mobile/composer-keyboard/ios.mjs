// Composer autocomplete placement on iOS with the software keyboard: chat, workspace
// draft tab, and New workspace. Run where agent-device reaches the simulator, with the
// development app connected to the fixture host. See docs/mobile-testing.md.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { resolveAutocompletePlacement } from "./autocomplete-placement.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const env = (name, fallback) => process.env[`PASEO_COMPOSER_KEYBOARD_${name}`] ?? fallback;
const serverId = env("SERVER_ID");
const agentId = env("AGENT_ID");
const workspaceId = env("WORKSPACE_ID");
const scenario = env("SCENARIO", "all");
if (
  !serverId ||
  (scenario !== "send" && !workspaceId) ||
  (["all", "send"].includes(scenario) && !agentId)
) {
  throw new Error(
    "Set PASEO_COMPOSER_KEYBOARD_SERVER_ID, _AGENT_ID (an idle chat) and _WORKSPACE_ID (its workspace)",
  );
}
const draftId = env("DRAFT_ID", "composer-keyboard");
const session = env("SESSION", "composer-keyboard-ios");
const device = env("DEVICE", "iPhone 16 Pro");
const udid = env("UDID");
const deviceArgs = udid ? ["--udid", udid] : ["--device", device];
const artifactsDir = env(
  "ARTIFACTS_DIR",
  path.join(repoRoot, ".dev/agent-device-artifacts/composer-keyboard-ios"),
);
const grownPrefix = "grown line one\ngrown line two\ngrown line three\n";
// Partial queries with known best matches. `inserted` is the composer text after
// tapping the best match.
const fileCase = { text: "@app", expected: "packages/app", inserted: '"packages/app"' };
// The release skills ship in this repository's .claude/skills.
const skillCase = { text: "/release", expected: "/release-beta", inserted: "/release-beta " };
// The chat fixture's mock provider lists one command.
const chatCommandCase = { text: "/mo", expected: "/mock", inserted: "/mock " };

fs.mkdirSync(artifactsDir, { recursive: true });

function ad(...args) {
  return execFileSync("agent-device", [args[0], "--session", session, ...args.slice(1)], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function snapshot(name) {
  const output = ad("snapshot", "--raw", "--json");
  fs.writeFileSync(path.join(artifactsDir, `${name}.json`), output);
  ad("screenshot", path.join(artifactsDir, `${name}.png`));
  return JSON.parse(output);
}

const nodeById = (snap, id) => snap.data.nodes.find((node) => node.identifier === id && node.rect);
const keyboardShown = (snap) => snap.data.nodes.some((node) => node.type === "Keyboard");
const composerText = (snap) =>
  snap.data.nodes.find((node) => node.type === "TextView" && node.rect)?.value ?? "";

async function waitFor(name, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const snap = snapshot(name);
    if (predicate(snap)) return snap;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${name}`);
    await sleep(500);
  }
}

// Keyboard motion has settled once two snapshots agree on the composer position. The
// popover shows a loading row until the host lists its commands; a cold Claude list is slow.
async function settledPlacement(name, keyboard) {
  let previousTop;
  return waitFor(
    name,
    (snap) => {
      const composer = nodeById(snap, "message-input-root");
      if (!nodeById(snap, "composer-autocomplete-popover") || !composer) return false;
      if (nodeById(snap, "composer-autocomplete-loading")) return false;
      if (keyboardShown(snap) !== keyboard) return false;
      const stable = composer.rect.y === previousTop;
      previousTop = composer.rect.y;
      return stable;
    },
    30_000,
  );
}

function assertPlacement(name, snap, expected) {
  const placement = resolveAutocompletePlacement(snap, { expected, anchorGap: 12 });
  process.stdout.write(
    `PASS ${name}: popover ${Math.round(placement.popover.y)}-${Math.round(
      placement.popover.y + placement.popover.height,
    )} above composer ${Math.round(placement.composer.y)}, ${expected} drawn\n`,
  );
  return placement;
}

// iOS has no generic keyboard dismissal. Tapping the chat stream dismisses it; a
// draft has no stream, so open and close the model sheet, which takes input focus.
async function dismissKeyboard(snap) {
  const composer = nodeById(snap, "message-input-root").rect;
  ad("press", "4", String(Math.round(composer.y - 8)));
  await sleep(1_000);
  if (!keyboardShown(snapshot("dismiss-keyboard"))) return;
  const sheetOpen = (sheet) =>
    sheet.data.nodes.some((node) => node.type === "Button" && node.label === "Close");
  ad("press", 'id="combined-model-selector"');
  await waitFor("dismiss-keyboard-sheet", sheetOpen);
  ad("press", 'label="Close"');
  // The input is not hittable until the sheet has gone.
  await waitFor("dismiss-keyboard-done", (done) => !sheetOpen(done) && !keyboardShown(done));
}

// Tap past the end of the (short) last line so the caret lands after the mention.
// The input's right padding holds the fullscreen toggle; stay clear of it.
function focusAtEnd(snap) {
  const input = snap.data.nodes.find((node) => node.type === "TextView" && node.rect)?.rect;
  if (!input) throw new Error("Missing composer input");
  ad(
    "press",
    String(Math.round(input.x + input.width * 0.7)),
    String(Math.round(input.y + input.height - 6)),
  );
}

// `fill` cannot replace a multi-line draft or write an empty one, so delete from the end.
async function clearInput(name) {
  focusAtEnd(snapshot(`${name}-before-clear`));
  const keyboard = await waitFor(`${name}-clear`, keyboardShown);
  const deleteKey = keyboard.data.nodes.find(
    (node) => node.type === "Key" && node.label === "delete" && node.rect,
  )?.rect;
  if (!deleteKey) throw new Error("Missing keyboard delete key");
  const length = composerText(keyboard).length;
  for (let remaining = length + 2; remaining > 0; remaining -= 100) {
    ad(
      "press",
      String(Math.round(deleteKey.x + deleteKey.width / 2)),
      String(Math.round(deleteKey.y + deleteKey.height / 2)),
      "--count",
      String(Math.min(remaining, 100)),
      "--interval-ms",
      "40",
    );
  }
}

// The accessibility value drops a trailing space.
const sameText = (actual, expected) => actual.trimEnd() === expected.trimEnd();

async function selectRow(name, row, inserted) {
  ad("press", String(row.x), String(row.y));
  const selected = await waitFor(`${name}-selected`, (snap) =>
    sameText(composerText(snap), inserted),
  );
  if (!keyboardShown(selected)) throw new Error(`Selecting ${row.label} closed the keyboard`);
  process.stdout.write(
    `PASS ${name}: tapped ${row.label}, composer now ${JSON.stringify(inserted)}\n`,
  );
}

async function runCase(host, kind, { text, expected, inserted, selectionKeyboard = "reopened" }) {
  const name = `${host}-${kind}`;
  await clearInput(name);
  await dismissKeyboard(snapshot(`${name}-empty`));
  // fill taps the input and types at once, so suggestions open while the keyboard opens.
  ad("fill", "editable=true", text);
  assertPlacement(
    `${name} opened while keyboard opens`,
    await settledPlacement(`${name}-opening`, true),
    expected,
  );
  await clearInput(`${name}-settled`);
  await waitFor(`${name}-settled-empty`, (snap) => composerText(snap) === "");
  ad("type", text);
  const opened = assertPlacement(
    `${name} opened after keyboard settled`,
    await settledPlacement(`${name}-open`, true),
    expected,
  );
  if (selectionKeyboard === "shown") {
    await selectRow(name, opened, inserted);
    return;
  }
  await dismissKeyboard(snapshot(`${name}-before-close`));
  const closed = assertPlacement(
    `${name} keyboard closed`,
    await settledPlacement(`${name}-closed`, false),
    expected,
  );
  if (selectionKeyboard === "hidden") {
    await selectRow(name, closed, inserted);
    return;
  }
  focusAtEnd(snapshot(`${name}-before-reopen`));
  const reopened = assertPlacement(
    `${name} keyboard opened under open suggestions`,
    await settledPlacement(`${name}-reopened`, true),
    expected,
  );
  await selectRow(name, reopened, inserted);
}

// Drafts list commands for their selected provider, and a fresh install selects none.
async function selectClaudeModel(host) {
  ad("press", 'id="combined-model-selector"');
  await waitFor(`${host}-model-sheet`, (snap) => Boolean(nodeById(snap, "agent-controls-model")));
  ad("press", 'id="agent-controls-model"');
  await waitFor(`${host}-providers`, (snap) => Boolean(nodeById(snap, "model-provider-claude")));
  ad("press", 'id="model-provider-claude"');
  const models = await waitFor(`${host}-models`, (snap) =>
    snap.data.nodes.some((node) => node.identifier?.startsWith("model-row-claude-") && node.rect),
  );
  const row = models.data.nodes.find(
    (node) => node.identifier?.startsWith("model-row-claude-") && node.rect,
  ).rect;
  ad(
    "press",
    String(Math.round(row.x + row.width / 2)),
    String(Math.round(row.y + row.height / 2)),
  );
  await waitFor(`${host}-model-selected`, (snap) =>
    Boolean(nodeById(snap, "agent-controls-thinking")),
  );
  ad("press", 'label="Close"');
  await waitFor(`${host}-model-closed`, (snap) => !nodeById(snap, "agent-controls-model"));
}

async function runHost(host) {
  if (host !== "chat") await selectClaudeModel(host);
  await runCase(host, "commands", host === "chat" ? chatCommandCase : skillCase);
  await runCase(host, "files", fileCase);
  await runCase(host, "files-grown", {
    text: `${grownPrefix}${fileCase.text}`,
    expected: fileCase.expected,
    inserted: `${grownPrefix}${fileCase.inserted}`,
  });
  await clearInput(`${host}-done`);
  await dismissKeyboard(snapshot(`${host}-done`));
}

// These cases use the selected draft provider's real skills. Run on a 402pt-wide
// iPhone for growth and a small phone (SE) for previews, with Codex selected.
async function runLiveGrowth() {
  await clearInput("live-growth");
  ad("type", "Please do the following now /paseo");
  const before = await settledPlacement("live-growth-before", true);
  assertPlacement("before growth", before, "/paseo");
  const inputHeight = (snap) =>
    snap.data.nodes.find((node) => node.type === "TextView").rect.height;
  ad("type", "--", "-committee");
  const grown = await settledPlacement("live-growth-after", true);
  if (inputHeight(grown) <= inputHeight(before))
    throw new Error("Draft did not wrap onto a new line");
  assertPlacement("live growth without reopening", grown, "/paseo-committee");
  const deleteKey = grown.data.nodes.find(
    (node) => node.type === "Key" && node.label === "delete",
  ).rect;
  ad(
    "press",
    String(deleteKey.x + deleteKey.width / 2),
    String(deleteKey.y + deleteKey.height / 2),
    "--count",
    "10",
    "--interval-ms",
    "40",
  );
  const shrunk = await settledPlacement("live-growth-shrunk", true);
  if (inputHeight(shrunk) !== inputHeight(before))
    throw new Error("Draft did not shrink back to one line");
  assertPlacement("live shrink without reopening", shrunk, "/paseo");
  ad("type", "--", "-committ");
  const partial = await settledPlacement("live-growth-partial", true);
  if (!sameText(composerText(partial), "Please do the following now /paseo-committ")) {
    throw new Error("Could not prepare a partial command for selection");
  }
  const row = assertPlacement("partial command after growth", partial, "/paseo-committee");
  ad("press", String(row.x), String(row.y));
  await waitFor("live-growth-selected", (snap) =>
    sameText(composerText(snap), "Please do the following now /paseo-committee "),
  );
  await clearInput("live-growth-done");
}

async function runBoundedPreview() {
  const prefix =
    "Please do the following / testing inline selection.\n" +
    "Line two with details.\nLine three with details.\nLine four with details.\n" +
    "Line five with details.\nLine six with details.\nLine seven with details.\nPlease use ";
  await runCase("preview", "long", {
    text: `${prefix}/openai`,
    expected: "/openai-docs",
    inserted: `${prefix}/openai-docs `,
    selectionKeyboard: "shown",
  });
  await runCase("preview", "long-hidden", {
    text: `${prefix}/openai`,
    expected: "/openai-docs",
    inserted: `${prefix}/openai-docs `,
    selectionKeyboard: "hidden",
  });
  await runCase("preview", "longest", {
    text: `${prefix}/paseo-plug`,
    expected: "/paseo-plugin",
    inserted: `${prefix}/paseo-plugin `,
    selectionKeyboard: "shown",
  });
  await runCase("preview", "short", {
    text: `${prefix}/com`,
    expected: "/commit",
    inserted: `${prefix}/commit `,
    selectionKeyboard: "shown",
  });
  await runCase("preview", "files", fileCase);
}

// A finger drifts a few points during a tap, so tap the composer's controls with a
// short drag while the keyboard is open. The model picker must open, and on a wide
// layout its popover must end above the keyboard.
function dragTap(rect) {
  ad(
    "gesture",
    "pan",
    String(Math.round(rect.x + rect.width / 2)),
    String(Math.round(rect.y + rect.height / 2)),
    "0",
    "3",
    "120",
  );
}

// Waits until the keyboard is shown and the node with `id` stops moving.
async function settledWithKeyboard(name, id) {
  let previousTop;
  return waitFor(name, (snap) => {
    const node = nodeById(snap, id);
    if (!node || !keyboardShown(snap)) return false;
    const stable = node.rect.y === previousTop;
    previousTop = node.rect.y;
    return stable;
  });
}

const keyboardTop = (snap) =>
  snap.data.nodes.find((node) => node.type === "Keyboard" && node.rect).rect.y;

async function runControlTaps() {
  await clearInput("controls");
  const attach = nodeById(
    await settledWithKeyboard("controls-attach-before", "message-input-root"),
    "message-input-attach-button",
  );
  dragTap(attach.rect);
  // Wide layouts show the attachment menu as a popover and phones as a sheet; both list the items.
  await waitFor("controls-attach-menu", (snap) =>
    Boolean(nodeById(snap, "message-input-attachment-menu-item-file")),
  );
  process.stdout.write("PASS drag tap on attach opened the attachment menu\n");
  // The open menu hides the composer from accessibility. Its backdrop covers the top-left corner.
  ad("press", "20", "120");
  await waitFor("controls-attach-closed", (snap) => Boolean(nodeById(snap, "message-input-root")));
  await clearInput("controls-model");

  const trigger = nodeById(
    await settledWithKeyboard("controls-model-before", "message-input-root"),
    "combined-model-selector",
  );
  dragTap(trigger.rect);
  const sheetOpen = (snap) =>
    snap.data.nodes.some((node) => node.type === "Button" && node.label === "Close");
  const opened = await waitFor(
    "controls-model-picker",
    (snap) => Boolean(nodeById(snap, "combobox-desktop-container")) || sheetOpen(snap),
  );
  process.stdout.write("PASS drag tap on the model selector opened the picker\n");
  if (!nodeById(opened, "combobox-desktop-container")) return;
  const settled = await settledWithKeyboard("controls-model-popover", "combobox-desktop-container");
  const frame = nodeById(settled, "combobox-desktop-container").rect;
  const bottom = frame.y + frame.height;
  const covered = frame.y < trigger.rect.y + trigger.rect.height && bottom > trigger.rect.y;
  if (covered || bottom > keyboardTop(settled) + 1) {
    throw new Error(
      `Model popover spans ${Math.round(frame.y)}-${Math.round(bottom)}; it must clear the trigger at ${Math.round(trigger.rect.y)} and the keyboard at ${Math.round(keyboardTop(settled))}`,
    );
  }
  process.stdout.write(
    `PASS model popover ${Math.round(frame.y)}-${Math.round(bottom)} clears the trigger and the keyboard\n`,
  );
}

// Fullscreen is a layout mode of the same mounted editor: the toggle keeps its focus and
// the keyboard, and each mode lands at its resting place. A focus loss used to close
// the keyboard on every toggle, and a stale keyboard lift left the fullscreen composer
// 310pt above the screen with only Send visible. Sample for a while after each
// toggle, because the stale lift could land late.
const fullscreenDraft = Array.from(
  { length: 8 },
  (_, line) => `Line ${line + 1} of the fullscreen draft`,
).join("\n");

async function assertFullscreenToggleHolds(name, place) {
  const deadline = Date.now() + 2_500;
  let samples = 0;
  while (Date.now() < deadline || samples < 3) {
    const snap = snapshot(`${name}-${samples}`);
    samples += 1;
    // A dismissed keyboard stays in the tree for a while, parked below the screen.
    const screen = snap.data.nodes.find((node) => node.type === "Application").rect;
    if (!keyboardShown(snap) || keyboardTop(snap) >= screen.y + screen.height)
      throw new Error(`${name}: the toggle closed the keyboard`);
    const problem = place(snap, keyboardTop(snap));
    if (problem) throw new Error(`${name}: ${problem}`);
  }
  process.stdout.write(`PASS ${name}: keyboard open and placement held over ${samples} samples\n`);
}

// New workspace submits with Create where a chat has Send.
const sendButton = (snap) =>
  snap.data.nodes.find(
    (node) =>
      node.type === "Button" &&
      node.rect &&
      (node.label === "Send message" || node.identifier === "workspace-create-submit"),
  )?.rect;

const enteredFullscreen = (snap, keyboard) => {
  const frame = nodeById(snap, "composer-fullscreen")?.rect;
  const send = sendButton(snap);
  if (!frame || !send) return "fullscreen composer or Send is missing";
  // The frame fills the screen below the safe area, behind the keyboard.
  if (frame.y < 0 || frame.y + frame.height < keyboard)
    return `fullscreen composer spans ${Math.round(frame.y)}-${Math.round(frame.y + frame.height)}, not the screen behind the keyboard at ${Math.round(keyboard)}`;
  if (send.y + send.height > keyboard + 1)
    return `Send ends at ${Math.round(send.y + send.height)}, below the keyboard at ${Math.round(keyboard)}`;
  return null;
};

// Leaving fullscreen returns the composer to where it rested on the keyboard before.
const exitedFullscreen = (resting) => (snap) => {
  if (nodeById(snap, "composer-fullscreen")) return "still fullscreen";
  const composer = nodeById(snap, "message-input-root")?.rect;
  if (!composer) return "composer is missing";
  const bottom = composer.y + composer.height;
  if (Math.abs(bottom - resting) > 1)
    return `composer ends at ${Math.round(bottom)}, not at its resting ${Math.round(resting)}`;
  return null;
};

// Snapshots sample about once a second, so they cannot see one wrong frame. Record the
// screen through a run of toggles instead: Send has one place inline and one in
// fullscreen, and every recorded frame must draw it at one of the two. A keyboard lift
// that landed a frame after its layout drew Send 310pt higher for that frame. Needs
// ffmpeg on the PATH.
async function assertSendHoldsEveryFrame(name, { screen, keyboard, sends, toggle }) {
  const video = path.join(artifactsDir, `${name.replaceAll(" ", "-")}.mp4`);
  const recorder = spawn(
    "xcrun",
    ["simctl", "io", udid ?? "booted", "recordVideo", "--codec", "h264", "--force", video],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const finished = new Promise((resolve) => recorder.once("exit", resolve));
  await new Promise((resolve, reject) => {
    recorder.stderr.on("data", (chunk) => {
      if (String(chunk).includes("Recording started")) resolve();
    });
    finished.then(() => reject(new Error(`${name}: the screen recording did not start`)));
  });
  // The first frame is the settled inline composer.
  await sleep(500);
  await toggle();
  await sleep(1_000);
  recorder.kill("SIGINT");
  await finished;

  // Decode the column of the screen that holds Send in both modes, one pixel per point.
  const left = Math.floor(Math.min(...sends.map((send) => send.x)));
  const right = Math.ceil(Math.max(...sends.map((send) => send.x + send.width)));
  const width = right - left;
  const height = Math.round(screen.height);
  const column = `crop=iw*${width / screen.width}:ih:iw*${left / screen.width}:0,scale=${width}:${height}`;
  const pixels = execFileSync(
    "ffmpeg",
    ["-loglevel", "fatal", "-i", video, "-fps_mode", "passthrough", "-vf", column].concat([
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-",
    ]),
    { maxBuffer: 1024 ** 3 },
  );
  const frameSize = width * height * 3;
  const frameCount = Math.floor(pixels.length / frameSize);
  if (frameCount < 2) throw new Error(`${name}: the recording holds ${frameCount} frames`);

  // Send's colour is the commonest one in the middle of its inline rect.
  const [inline] = sends;
  const counts = new Map();
  for (let y = inline.y + inline.height / 4; y < inline.y + (inline.height * 3) / 4; y += 1) {
    for (let x = inline.x + inline.width / 4; x < inline.x + (inline.width * 3) / 4; x += 1) {
      const at = (Math.round(y) * width + Math.round(x - left)) * 3;
      const colour = (pixels[at] >> 3) * 1024 + (pixels[at + 1] >> 3) * 32 + (pixels[at + 2] >> 3);
      counts.set(colour, (counts.get(colour) ?? 0) + 1);
    }
  }
  const [accent] = [...counts].sort((a, b) => b[1] - a[1])[0];
  const isAccent = (at) =>
    Math.abs((pixels[at] >> 3) - Math.floor(accent / 1024)) <= 2 &&
    Math.abs((pixels[at + 1] >> 3) - (Math.floor(accent / 32) % 32)) <= 2 &&
    Math.abs((pixels[at + 2] >> 3) - (accent % 32)) <= 2;
  // The vertical centre of the rows Send's colour fills, above the keyboard.
  const sendCentre = (frame) => {
    const rows = [];
    for (let y = 0; y < Math.floor(keyboard); y += 1) {
      let filled = 0;
      for (let x = 0; x < width; x += 1) {
        if (isAccent(frame * frameSize + (y * width + x) * 3)) filled += 1;
      }
      if (filled >= inline.width * 0.4) rows.push(y);
    }
    return rows.length > 0 ? (rows[0] + rows.at(-1) + 1) / 2 : null;
  };
  const places = [];
  for (let frame = 0; frame < frameCount; frame += 1) {
    const centre = sendCentre(frame);
    const known = places.some(
      (place) =>
        place === centre || (place !== null && centre !== null && Math.abs(place - centre) <= 2),
    );
    if (known) continue;
    if (places.length === 2) {
      const drawn = centre === null ? "did not draw Send" : `drew Send at ${Math.round(centre)}`;
      throw new Error(
        `${name}: frame ${frame + 1} of ${frameCount} ${drawn}; it rests at ${places.map((place) => (place === null ? "nowhere" : Math.round(place))).join(" and ")}. See ${video}`,
      );
    }
    places.push(centre);
  }
  if (places.length !== 2 || places.includes(null))
    throw new Error(`${name}: expected Send at two places, saw ${places.join(" and ")}`);
  process.stdout.write(
    `PASS ${name}: Send drawn only at ${places.map(Math.round).join(" and ")} over ${frameCount} frames\n`,
  );
}

async function runFullscreenToggles(host) {
  // The enter glyph sits in the input's own padding, so selectors report it covered.
  const buttonCentre = (name, snap, label) => {
    const button = snap.data.nodes.find(
      (node) => node.type === "Button" && node.label === label && node.rect,
    )?.rect;
    if (!button) throw new Error(`${name}: missing ${label}`);
    return [
      String(Math.round(button.x + button.width / 2)),
      String(Math.round(button.y + button.height / 2)),
    ];
  };
  const pressButton = (name, label) => ad("press", ...buttonCentre(name, snapshot(name), label));
  // A run that failed in fullscreen leaves the composer there.
  if (nodeById(snapshot(`${host}-fullscreen-start`), "composer-fullscreen"))
    pressButton(`${host} fullscreen start`, "Exit fullscreen");
  await clearInput(`${host}-fullscreen`);
  ad("type", fullscreenDraft);
  const typed = nodeById(
    await settledWithKeyboard(`${host}-fullscreen-typed`, "message-input-root"),
    "message-input-root",
  ).rect;
  const resting = typed.y + typed.height;
  for (let round = 1; round <= 4; round += 1) {
    pressButton(`${host} fullscreen enter ${round} button`, "Fullscreen");
    await assertFullscreenToggleHolds(`${host} fullscreen enter ${round}`, enteredFullscreen);
    pressButton(`${host} fullscreen exit ${round} button`, "Exit fullscreen");
    await assertFullscreenToggleHolds(
      `${host} fullscreen exit ${round}`,
      exitedFullscreen(resting),
    );
  }

  const inline = snapshot(`${host}-fullscreen-frames-inline`);
  const enter = buttonCentre(`${host} fullscreen frames`, inline, "Fullscreen");
  ad("press", ...enter);
  const entered = await waitFor(`${host}-fullscreen-frames-entered`, (snap) =>
    Boolean(nodeById(snap, "composer-fullscreen") && sendButton(snap)),
  );
  const exit = buttonCentre(`${host} fullscreen frames`, entered, "Exit fullscreen");
  ad("press", ...exit);
  await waitFor(
    `${host}-fullscreen-frames-exited`,
    (snap) => !nodeById(snap, "composer-fullscreen"),
  );
  await assertSendHoldsEveryFrame(`${host} fullscreen frames`, {
    screen: inline.data.nodes.find((node) => node.type === "Application").rect,
    keyboard: keyboardTop(inline),
    sends: [sendButton(inline), sendButton(entered)],
    toggle: async () => {
      for (let round = 1; round <= 8; round += 1) {
        ad("press", ...enter);
        await sleep(600);
        ad("press", ...exit);
        await sleep(600);
      }
    },
  });
  await clearInput(`${host}-fullscreen-done`);
}

// Queue the entire tap while Hermes is busy. Otherwise Press In can commit the
// native driver's latest JS value separately from the resize that clears the draft.
async function sendWhileBusy() {
  const stall = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("./stall-hermes.mjs", import.meta.url)),
      env("METRO_PORT", "8082"),
      "1200",
      env("APP_ID", "sh.paseo.debug"),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const finished = new Promise((resolve) => stall.once("exit", resolve));
  let tap;
  let stallInterval;
  for await (const line of createInterface({ input: stall.stdout })) {
    if (line === "sent") {
      // Allow the debugger request to reach Hermes. The simulator and the test
      // share the Mac's clock, so we can check the entire press below.
      await sleep(150);
      const start = Date.now();
      ad("press", 'label="Send message"');
      tap = { start, end: Date.now() };
    } else {
      stallInterval = JSON.parse(line);
    }
  }
  if ((await finished) !== 0 || !stallInterval || !tap)
    throw new Error("Could not stall Hermes during Send");
  if (tap.start < stallInterval.start || tap.end > stallInterval.end) {
    throw new Error(`Send missed the Hermes stall: ${JSON.stringify({ tap, stallInterval })}`);
  }
  process.stdout.write(
    `Send at ${tap.start - stallInterval.start}–${tap.end - stallInterval.start} ms of ${stallInterval.end - stallInterval.start} ms stall\n`,
  );
}

if (scenario === "send") {
  ad("open", `paseo://h/${serverId}/agent/${agentId}`, "--platform", "ios", ...deviceArgs);
  const composer = (snap) => nodeById(snap, "message-input-root")?.rect;
  const idle = (snap) =>
    composer(snap) &&
    !keyboardShown(snap) &&
    !composerText(snap) &&
    !snap.data.nodes.some((node) => node.label === "Stop agent");
  const baseline = await waitFor("send-resting", idle, 60_000);
  const resting = composer(baseline);
  const timeline = (snap) => nodeById(snap, "composer-dock-content").rect;
  if (timeline(baseline).y !== nodeById(baseline, "composer-viewport").rect.y) {
    throw new Error("Start with the keyboard closed and the chat at rest");
  }
  for (let round = 1; round <= 3; round += 1) {
    ad("fill", "editable=true", "one\ntwo\nthree\nfour\nfive\nsix");
    await waitFor(
      `send-${round}-grown`,
      (snap) => keyboardShown(snap) && sendButton(snap) && composer(snap)?.height > resting.height,
    );
    await sendWhileBusy();
    const settled = await waitFor(`send-${round}-closed`, idle, 30_000);
    const closed = composer(settled);
    if (Math.abs(closed.y - resting.y) > 1 || Math.abs(closed.height - resting.height) > 1) {
      throw new Error(
        `Send ${round}: expected composer at ${resting.y} height ${resting.height}, got ${closed.y} height ${closed.height}`,
      );
    }
    if (Math.abs(timeline(settled).y - timeline(baseline).y) > 1) {
      throw new Error(`Send ${round}: chat stayed at ${timeline(settled).y}`);
    }
    process.stdout.write(
      `PASS Send ${round}: composer returned to ${closed.y} height ${closed.height}\n`,
    );
  }
  process.exit(0);
}

if (scenario !== "all") {
  ad(
    "open",
    `paseo://h/${serverId}/workspace/${workspaceId}?open=draft%3A${draftId}`,
    "--platform",
    "ios",
    ...deviceArgs,
  );
  await waitFor("draft", (snap) => Boolean(nodeById(snap, "message-input-root")), 60_000);
  if (scenario === "growth") await runLiveGrowth();
  else if (scenario === "previews") await runBoundedPreview();
  else if (scenario === "controls") await runControlTaps();
  else if (scenario === "fullscreen") {
    await runFullscreenToggles("draft");
    // New workspace hides its header in fullscreen, which resizes the dock on each toggle.
    ad("open", `paseo://new?serverId=${serverId}`, "--platform", "ios", ...deviceArgs);
    await waitFor("new-workspace", (snap) => Boolean(nodeById(snap, "message-input-root")), 60_000);
    await runFullscreenToggles("new-workspace");
  } else throw new Error(`Unknown scenario: ${scenario}`);
  process.stdout.write(`Composer ${scenario} regression passed. Artifacts: ${artifactsDir}\n`);
  process.exit(0);
}

const hosts = [
  ["chat", `paseo://h/${serverId}/agent/${agentId}`],
  ["workspace-draft", `paseo://h/${serverId}/workspace/${workspaceId}?open=draft%3A${draftId}`],
  ["new-workspace", `paseo://new?serverId=${serverId}`],
];
for (const [host, url] of hosts) {
  ad("open", url, "--platform", "ios", ...deviceArgs);
  await waitFor(host, (snap) => Boolean(nodeById(snap, "message-input-root")), 60_000);
  await runHost(host);
}
process.stdout.write(`Composer autocomplete placement passed. Artifacts: ${artifactsDir}\n`);
