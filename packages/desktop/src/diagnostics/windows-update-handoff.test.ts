import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWindowsUpdateHandoff } from "./windows-update-handoff.js";

describe("Windows update handoff", () => {
  let directory: string;
  const log = { info: vi.fn(), warn: vi.fn() };

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "paseo-update-"));
    vi.clearAllMocks();
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it.each(["0.20.2", "0.21.1"])("reports the next launch of %s only once", (version) => {
    createWindowsUpdateHandoff(directory, "0.20.2", log).record();
    createWindowsUpdateHandoff(directory, version, log).report();
    createWindowsUpdateHandoff(directory, version, log).report();

    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith("[auto-updater] first launch after update handoff", {
      previousVersion: "0.20.2",
      currentVersion: version,
      versionChanged: version !== "0.20.2",
    });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("stays quiet on ordinary launches", () => {
    createWindowsUpdateHandoff(directory, "0.20.2", log).report();
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("discards a malformed marker without logging its contents", () => {
    writeFileSync(path.join(directory, "windows-update-handoff.version"), "invalid\ncontent");
    const handoff = createWindowsUpdateHandoff(directory, "0.20.2", log);
    handoff.report();
    handoff.report();
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn.mock.calls).toEqual([["[auto-updater] invalid update handoff version"]]);
  });

  it("does not interrupt shutdown if the marker cannot be written", () => {
    createWindowsUpdateHandoff(path.join(directory, "missing"), "0.20.2", log).record();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});
