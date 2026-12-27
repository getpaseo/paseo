import { describe, expect, it } from "vitest";
import {
  createLinuxOutputMuteBackend,
  type CommandOptions,
  type CommandResult,
} from "./linux-backend";

const NOT_FOUND: CommandResult = { ok: false, stdout: "", stderr: "not found" };

interface Sink {
  id: number;
  name: string;
  profile?: string;
}

const SPEAKERS: Sink = { id: 47, name: "alsa_output.pci-0000_00_1f.3.analog-stereo" };
const HEADSET = "bluez_output.AA_BB_CC_DD_EE_FF.1";
const MUSIC: Sink = { id: 60, name: HEADSET, profile: "a2dp-sink" };
const CALL: Sink = { id: 61, name: HEADSET, profile: "headset-head-unit" };

function keyOf(sink: Sink): string {
  return sink.profile ? `${sink.name}@${sink.profile}` : sink.name;
}

/** One default sink, with WirePlumber's habit of remembering the mute of each profile. */
class FakeLinuxAudio {
  tool: "wpctl" | "pactl" = "wpctl";
  sink: Sink = SPEAKERS;
  others: Sink[] = [];
  readonly mutes = new Map<string, boolean>();
  writesFail = false;
  readonly commands: string[] = [];
  readonly options: CommandOptions[] = [];

  isMuted(sink: Sink = this.sink): boolean {
    return this.mutes.get(keyOf(sink)) ?? false;
  }
  userSetsMute(muted: boolean) {
    this.mutes.set(keyOf(this.sink), muted);
  }

  readonly run = async (
    command: string,
    args: readonly string[],
    options: CommandOptions,
  ): Promise<CommandResult> => {
    this.commands.push([command, ...args].join(" "));
    this.options.push(options);
    if (command !== this.tool) return NOT_FOUND;
    return command === "wpctl" ? this.wpctl(args) : this.pactl(args);
  };

  private wpctl([action, target, value]: readonly string[]): CommandResult {
    const sink =
      target === "@DEFAULT_AUDIO_SINK@"
        ? this.sink
        : [this.sink, ...this.others].find((candidate) => String(candidate.id) === target);
    if (!sink) return NOT_FOUND;
    if (action === "inspect") {
      const lines = [`id ${sink.id}, type PipeWire:Interface:Node`];
      if (sink.profile) lines.push(`    api.bluez5.profile = "${sink.profile}"`);
      lines.push(`  * node.name = "${sink.name}"`);
      return { ok: true, stdout: lines.join("\n"), stderr: "" };
    }
    if (action === "get-volume") {
      const suffix = this.isMuted(sink) ? " [MUTED]" : "";
      return { ok: true, stdout: `Volume: 0.45${suffix}\n`, stderr: "" };
    }
    return this.write(sink, value);
  }

  private pactl([action, target, value]: readonly string[]): CommandResult {
    if (action === "get-default-sink") {
      return { ok: true, stdout: `${this.sink.name}\n`, stderr: "" };
    }
    if (target !== this.sink.name) return NOT_FOUND;
    if (action === "get-sink-mute") {
      const muted = this.isMuted() ? "yes" : "no";
      return { ok: true, stdout: `Other Mute: no\nMute: ${muted}\n`, stderr: "" };
    }
    return this.write(this.sink, value);
  }

  private write(sink: Sink, value: string | undefined): CommandResult {
    if (this.writesFail) return { ok: false, stdout: "", stderr: "refused" };
    this.mutes.set(keyOf(sink), value === "1");
    return { ok: true, stdout: "", stderr: "" };
  }
}

function createBackend(audio: FakeLinuxAudio) {
  const logged: string[] = [];
  let recheck: (() => Promise<void>) | null = null;
  const backend = createLinuxOutputMuteBackend({
    runCommand: audio.run,
    log: { info: (message) => logged.push(message), warn: (message) => logged.push(message) },
    scheduleRecheck(task) {
      recheck = task;
      return () => {
        recheck = null;
      };
    },
  });
  return {
    logged,
    setDesiredMuted: backend.setDesiredMuted,
    isRechecking: () => recheck !== null,
    async rechecks(count: number) {
      for (let i = 0; i < count && recheck; i += 1) {
        const task: () => Promise<void> = recheck;
        recheck = null;
        await task();
      }
    },
    count: (action: string) => logged.filter((line) => line.includes(`] ${action} `)).length,
  };
}

describe("createLinuxOutputMuteBackend", () => {
  it.each(["wpctl", "pactl"] as const)(
    "mutes and unmutes the default sink with %s",
    async (tool) => {
      const audio = new FakeLinuxAudio();
      audio.tool = tool;
      const backend = createBackend(audio);

      await backend.setDesiredMuted(true);
      expect(audio.isMuted()).toBe(true);
      await backend.setDesiredMuted(false);
      expect(audio.isMuted()).toBe(false);
      expect(backend.isRechecking()).toBe(false);
      for (const options of audio.options) {
        expect(options.env.LC_ALL).toBe("C");
        expect(options.timeoutMs).toBeGreaterThan(0);
      }
    },
  );

  it("leaves a sink the user had already muted", async () => {
    const audio = new FakeLinuxAudio();
    audio.userSetsMute(true);
    const backend = createBackend(audio);
    await backend.setDesiredMuted(true);
    await backend.setDesiredMuted(false);
    expect(audio.isMuted()).toBe(true);
    expect(backend.logged.some((line) => line.includes("respect-existing-mute"))).toBe(true);
  });

  it("follows a headset into its call profile and unmutes both profiles", async () => {
    const audio = new FakeLinuxAudio();
    audio.sink = MUSIC;
    const backend = createBackend(audio);
    await backend.setDesiredMuted(true);
    audio.sink = CALL;
    await backend.rechecks(1);
    expect(audio.isMuted(CALL)).toBe(true);

    await backend.setDesiredMuted(false);
    expect(audio.isMuted(CALL)).toBe(false);
    await backend.rechecks(2);
    // The music profile comes back as a new node, muted as WirePlumber remembered it.
    audio.sink = { ...MUSIC, id: 88 };
    expect(audio.isMuted()).toBe(true);
    await backend.rechecks(1);
    expect(audio.isMuted()).toBe(false);
    expect(backend.isRechecking()).toBe(false);
  });

  it("does not unmute another sink that reused the muted sink's ID", async () => {
    const audio = new FakeLinuxAudio();
    const backend = createBackend(audio);
    await backend.setDesiredMuted(true);
    audio.sink = { id: SPEAKERS.id, name: "alsa_output.usb-DAC" };
    audio.userSetsMute(true);
    await backend.setDesiredMuted(false);
    expect(audio.isMuted()).toBe(true);

    await backend.rechecks(20);
    expect(backend.isRechecking()).toBe(false);
    expect(backend.count("abandon")).toBe(1);
    expect(audio.isMuted()).toBe(true);
  });

  it("unmutes the sink it muted after the default moves elsewhere", async () => {
    const audio = new FakeLinuxAudio();
    const backend = createBackend(audio);
    await backend.setDesiredMuted(true);
    audio.others = [SPEAKERS];
    audio.sink = { id: 90, name: "alsa_output.usb-DAC" };
    await backend.rechecks(1);
    expect(audio.isMuted()).toBe(true);
    await backend.setDesiredMuted(false);
    expect([audio.isMuted(), audio.isMuted(SPEAKERS)]).toEqual([false, false]);
  });

  it("never mutes again after the user unmutes, and leaves a mute they set afterwards", async () => {
    const audio = new FakeLinuxAudio();
    const backend = createBackend(audio);
    await backend.setDesiredMuted(true);
    audio.userSetsMute(false);
    await backend.rechecks(5);
    expect(audio.isMuted()).toBe(false);
    expect(backend.count("respect-external-unmute")).toBe(1);

    audio.userSetsMute(true);
    await backend.setDesiredMuted(false);
    expect(audio.isMuted()).toBe(true);
  });

  it("keeps ownership when muted again before the headset has settled", async () => {
    const audio = new FakeLinuxAudio();
    audio.sink = MUSIC;
    const backend = createBackend(audio);
    await backend.setDesiredMuted(true);
    audio.sink = CALL;
    await backend.rechecks(1);
    await backend.setDesiredMuted(false);
    audio.sink = MUSIC;
    await backend.setDesiredMuted(true);
    await backend.setDesiredMuted(false);
    expect(audio.isMuted()).toBe(false);
  });

  it("retries an unmute that fails", async () => {
    const audio = new FakeLinuxAudio();
    const backend = createBackend(audio);
    await backend.setDesiredMuted(true);
    audio.writesFail = true;
    await backend.setDesiredMuted(false);
    expect(backend.count("unmute-failed")).toBe(1);
    audio.writesFail = false;
    await backend.rechecks(1);
    expect(audio.isMuted()).toBe(false);
  });

  it("owns nothing when the sink refuses to mute or there is no audio tool", async () => {
    const refused = new FakeLinuxAudio();
    refused.writesFail = true;
    const refusedBackend = createBackend(refused);
    await refusedBackend.setDesiredMuted(true);
    await refusedBackend.rechecks(3);
    expect(refusedBackend.count("mute-failed")).toBe(1);
    await refusedBackend.setDesiredMuted(false);
    expect(refusedBackend.isRechecking()).toBe(false);

    const missing = new FakeLinuxAudio();
    missing.sink = { id: 1, name: "" };
    const missingBackend = createBackend(missing);
    await missingBackend.setDesiredMuted(true);
    await missingBackend.setDesiredMuted(false);
    expect(missing.commands.some((command) => command.includes("set-"))).toBe(false);
    expect(missingBackend.isRechecking()).toBe(false);
  });

  it("logs each transition with its device, profile and ownership", async () => {
    const audio = new FakeLinuxAudio();
    audio.sink = CALL;
    const backend = createBackend(audio);
    await backend.setDesiredMuted(true);
    expect(backend.logged).toEqual([
      `[output-mute] mute ${JSON.stringify({
        desiredMuted: true,
        deviceId: "61",
        profileKey: keyOf(CALL),
        observedMuted: false,
        ownedProfiles: [keyOf(CALL)],
      })}`,
    ]);
  });
});
