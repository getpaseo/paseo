import { expect, test } from "vitest";
import { createMicrophoneOwners } from "./microphone-owners";

test("a plugin is refused while the app records and gets the microphone after release", async () => {
  const owners = createMicrophoneOwners();
  const app = await owners.claimForApp();

  expect(owners.claimForPlugin(async () => undefined)).toBeNull();

  app.release();
  expect(owners.claimForPlugin(async () => undefined)).not.toBeNull();
});

test("one plugin records at a time", () => {
  const owners = createMicrophoneOwners();
  const first = owners.claimForPlugin(async () => undefined);

  expect(owners.claimForPlugin(async () => undefined)).toBeNull();

  first?.release();
  expect(owners.claimForPlugin(async () => undefined)).not.toBeNull();
});

test("app capture waits for the plugin recording to stop", async () => {
  const owners = createMicrophoneOwners();
  const events: string[] = [];
  let finishStop: () => void = () => undefined;
  const plugin = owners.claimForPlugin(
    () =>
      new Promise<void>((resolve) => {
        events.push("plugin stopping");
        finishStop = () => {
          events.push("plugin stopped");
          plugin?.release();
          resolve();
        };
      }),
  );

  const appClaim = owners.claimForApp().then((claim) => {
    events.push("app claimed");
    return claim;
  });
  // While the plugin stops, neither it nor another plugin can take the microphone back.
  expect(owners.claimForPlugin(async () => undefined)).toBeNull();
  await Promise.resolve();
  expect(events).toEqual(["plugin stopping"]);

  finishStop();
  (await appClaim).release();
  expect(events).toEqual(["plugin stopping", "plugin stopped", "app claimed"]);
});

test("two app captures stop the plugin once and both hold the microphone", async () => {
  const owners = createMicrophoneOwners();
  let stops = 0;
  owners.claimForPlugin(async () => {
    stops += 1;
  });

  const [voice, dictation] = await Promise.all([owners.claimForApp(), owners.claimForApp()]);
  expect(stops).toBe(1);

  voice.release();
  voice.release();
  expect(owners.claimForPlugin(async () => undefined)).toBeNull();
  dictation.release();
  expect(owners.claimForPlugin(async () => undefined)).not.toBeNull();
});

test("a failing plugin stop still hands the microphone to the app", async () => {
  const owners = createMicrophoneOwners();
  owners.claimForPlugin(async () => {
    throw new Error("stop failed");
  });

  const app = await owners.claimForApp();
  app.release();
  expect(owners.claimForPlugin(async () => undefined)).not.toBeNull();
});
