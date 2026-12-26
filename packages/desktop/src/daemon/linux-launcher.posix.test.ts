import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parsePassthroughCliArgs } from "./cli/passthrough.js";

// The launcher reads Linux /proc state as well as POSIX command interfaces.
const it = test.runIf(process.platform === "linux");

const require = createRequire(import.meta.url);
const afterPack = require("../../scripts/after-pack.js").default;

function installStatusGrep(commands: string, noNewPrivs: boolean) {
  writeFileSync(join(commands, "status"), `NoNewPrivs:\t${noNewPrivs ? 1 : 0}\n`);
  writeFileSync(
    join(commands, "grep"),
    `#!/bin/sh
for arg do
  shift
  if [ "$arg" = /proc/self/status ]; then
    arg="$(dirname "$0")/status"
  fi
  set -- "$@" "$arg"
done
command -p grep "$@"
`,
  );
  chmodSync(join(commands, "grep"), 0o755);
}

it("reads the fixture status with an explicit grep pattern argument", () => {
  const commands = mkdtempSync(join(tmpdir(), "paseo-grep-"));
  try {
    for (const restricted of [false, true]) {
      installStatusGrep(commands, restricted);
      const result = spawnSync(join(commands, "grep"), [
        "-q",
        "-e",
        "^NoNewPrivs:[[:space:]]*0$",
        "/proc/self/status",
      ]);
      expect(result.status).toBe(restricted ? 1 : 0);
    }
  } finally {
    rmSync(commands, { recursive: true, force: true });
  }
});

async function launch(
  options: {
    namespaces?: boolean;
    helper?: string;
    mount?: string;
    noNewPrivs?: boolean;
    env?: NodeJS.ProcessEnv;
    args?: string[];
    symlink?: boolean;
    rerun?: boolean;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "paseo-launcher-"));
  try {
    const app = join(root, "app with spaces");
    const commands = join(root, "commands");
    mkdirSync(app);
    mkdirSync(commands);
    writeFileSync(
      join(app, "Paseo"),
      `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`,
    );
    chmodSync(join(app, "Paseo"), 0o755);
    // The command interface represents the host's userns policy, independent of CI's host.
    writeFileSync(join(commands, "unshare"), `#!/bin/sh\nexit ${options.namespaces ? 0 : 1}\n`);
    chmodSync(join(commands, "unshare"), 0o755);
    installStatusGrep(commands, options.noNewPrivs ?? false);
    for (const [name, output] of Object.entries({
      stat: options.helper ?? "1000:755",
      findmnt: options.mount ?? "rw",
    })) {
      writeFileSync(join(commands, name), `#!/bin/sh\nprintf '%s\\n' '${output}'\n`);
      chmodSync(join(commands, name), 0o755);
    }
    writeFileSync(join(app, "chrome-sandbox"), "helper");
    chmodSync(join(app, "chrome-sandbox"), 0o755);
    await afterPack({ appOutDir: app, electronPlatformName: "linux", arch: 1 });
    if (options.rerun) await afterPack({ appOutDir: app, electronPlatformName: "linux", arch: 1 });
    const executablePath = options.symlink ? join(root, "paseo") : join(app, "Paseo");
    if (options.symlink) symlinkSync(join(app, "Paseo"), executablePath);
    const args = options.args ?? ["path with spaces", "$(touch never)", "semi;colon", "*.txt"];
    const result = spawnSync(executablePath, args, {
      encoding: "utf8",
      env: {
        ...process.env,
        FORCE_COLOR: undefined,
        DISPLAY: undefined,
        PASEO_ELECTRON_FLAGS: undefined,
        PATH: `${commands}:${process.env.PATH}`,
        APPIMAGE: "/tmp/Paseo.AppImage",
        PASEO_DESKTOP_SMOKE: "0",
        ...options.env,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    return { args: JSON.parse(result.stdout), stderr: result.stderr, input: args };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("launches a portable app with the fallback on argv when user namespaces are denied", async () => {
  const result = await launch();
  expect(result.args).toEqual(["--no-sandbox", "--", ...result.input]);
  expect(result.stderr).toContain("[linux-sandbox] disabled");
});

it("keeps sandboxing for AppImage when the real user can create namespaces", async () => {
  const result = await launch({ namespaces: true });
  expect(result.args).toEqual(["--", ...result.input]);
  expect(result.stderr).toContain("[linux-sandbox] enabled: user namespaces available");
});

it("keeps sandboxing via the installed root-owned helper when userns is denied", async () => {
  const result = await launch({ helper: "0:4755", env: { APPIMAGE: "" } });
  expect(result.args).toEqual(["--", ...result.input]);
  expect(result.stderr).toContain("[linux-sandbox] enabled: root-owned SUID helper available");
});

it("rejects the root-owned helper when NoNewPrivs prevents gaining privileges", async () => {
  const result = await launch({
    helper: "0:4755",
    noNewPrivs: true,
    env: { APPIMAGE: "" },
  });
  expect(result.args).toEqual(["--no-sandbox", "--", ...result.input]);
  expect(result.stderr).toContain("no usable SUID helper");
});

it("does not trust 4755 on a nosuid mount", async () => {
  const result = await launch({ helper: "0:4755", mount: "rw,nosuid,nodev" });
  expect(result.args).toEqual(["--no-sandbox", "--", ...result.input]);
});

it("preserves sandbox flags and all Node entrypoint arguments without probing", async () => {
  const result = await launch({ env: { ELECTRON_RUN_AS_NODE: "1" }, args: ["--version"] });
  expect(result.args).toEqual(["--version"]);
  expect(result.stderr).toBe("");
});

it("reports an explicit user override without injecting a duplicate", async () => {
  const result = await launch({ namespaces: true, args: ["--no-sandbox", "--version"] });
  expect(result.args).toEqual(["--no-sandbox", "--", "--version"]);
  expect(result.stderr).toContain("[linux-sandbox] disabled: requested by --no-sandbox");
});

it("resolves symlink launches and keeps the real executable intact on repeated packaging", async () => {
  const result = await launch({ symlink: true, rerun: true });
  expect(result.args).toEqual(["--no-sandbox", "--", ...result.input]);
});

it("does not depend on APPIMAGE being present for an extracted portable app", async () => {
  const result = await launch({ env: { APPIMAGE: "" } });
  expect(result.args).toEqual(["--no-sandbox", "--", ...result.input]);
});

it("applies a debugging environment sandbox override before Chromium starts", async () => {
  const result = await launch({
    namespaces: true,
    env: { PASEO_ELECTRON_FLAGS: "--disable-gpu\t--no-sandbox" },
  });
  expect(result.args).toEqual(["--no-sandbox", "--", ...result.input]);
  expect(result.stderr).toContain("requested by PASEO_ELECTRON_FLAGS");
});

it("selects X11 before Electron starts when an X display is available", async () => {
  const result = await launch({ namespaces: true, env: { DISPLAY: ":0" } });
  expect(result.args).toEqual(["--ozone-platform=x11", "--", ...result.input]);
});

it.each([["--ozone-platform=wayland"], ["--ozone-platform-hint=auto"]])(
  "preserves an explicit backend argument %s",
  async (...args) => {
    const result = await launch({ namespaces: true, args, env: { DISPLAY: ":0" } });
    expect(result.args).toEqual(args);
  },
);

it.each([
  ["--ozone-platform", "wayland"],
  ["--ozone-platform-hint", "auto"],
])(
  "normalizes a separate-value backend argument %s before Electron starts",
  async (flag, value) => {
    const result = await launch({
      namespaces: true,
      args: [flag, value],
      env: { DISPLAY: ":0" },
    });
    expect(result.args).toEqual([`${flag}=${value}`]);
  },
);

it("passes an environment backend override to Electron on argv", async () => {
  const result = await launch({
    namespaces: true,
    env: { DISPLAY: ":0", PASEO_ELECTRON_FLAGS: "--ozone-platform=wayland" },
  });
  expect(result.args).toEqual(["--ozone-platform=wayland", "--", ...result.input]);
});

it.each(["--ozone-platform wayland", "--ozone-platform-hint auto"])(
  "passes separate-value environment backend arguments before startup: %s",
  async (flags) => {
    const result = await launch({
      namespaces: true,
      env: { DISPLAY: ":0", PASEO_ELECTRON_FLAGS: flags },
    });
    expect(result.args).toEqual([flags.replace(" ", "="), "--", ...result.input]);
  },
);

it("does not add graphics flags to Node entrypoints with an X display", async () => {
  const result = await launch({ env: { DISPLAY: ":0", ELECTRON_RUN_AS_NODE: "1" } });
  expect(result.args).toEqual(result.input);
});

it("places environment backend switches before CLI arguments without removing prompt text", async () => {
  const args = ["agent", "send", "ID", "--prompt", "--ozone-platform=x11 causes a blank window"];
  const result = await launch({
    namespaces: true,
    args,
    env: { DISPLAY: ":0", PASEO_ELECTRON_FLAGS: "--ozone-platform wayland" },
  });
  expect(
    parsePassthroughCliArgs({
      argv: ["/usr/bin/Paseo", ...result.args],
      isDefaultApp: false,
      forceCli: false,
    }),
  ).toEqual(args);
});

it("treats a backend switch in the CLI prompt as text", async () => {
  const args = ["agent", "send", "ID", "--prompt", "--ozone-platform=wayland"];
  const result = await launch({ namespaces: true, args, env: { DISPLAY: ":0" } });
  expect(result.args).toEqual(["--ozone-platform=x11", "--", ...args]);
});

it("does not treat CLI prompt data as a sandbox override", async () => {
  const args = ["agent", "send", "ID", "--prompt", "--no-sandbox"];
  const result = await launch({ namespaces: true, args });
  expect(result.args).toEqual(["--", ...args]);
  expect(result.stderr).toContain("[linux-sandbox] enabled");
});
