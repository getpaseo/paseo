const ELECTRON_ARG_PREFIXES = [
  "-psn_",
  "--class=",
  "--force-device-scale-factor=",
  "--inspect=",
  "--ozone-platform=",
  "--ozone-platform-hint=",
  "--remote-debugging-address=",
  "--remote-debugging-port=",
];
const ELECTRON_ARGS = new Set(["--allow-file-access-from-files", "--disable-gpu", "--no-sandbox"]);

function isElectronSwitch(arg: string): boolean {
  return ELECTRON_ARGS.has(arg) || ELECTRON_ARG_PREFIXES.some((prefix) => arg.startsWith(prefix));
}

// Everything after the executable (and, for the development app, its entrypoint).
export function getRawLaunchArgs(input: { argv: string[]; isDefaultApp: boolean }): string[] {
  if (!input.isDefaultApp) {
    return input.argv.slice(1);
  }
  // Electron retains switches before the development entrypoint. The entrypoint is `--app=<path>`
  // or the first non-switch argument.
  const entrypoint = input.argv.findIndex(
    (arg, index) => index > 0 && (!arg.startsWith("-") || arg.startsWith("--app=")),
  );
  return entrypoint === -1 ? [] : input.argv.slice(entrypoint + 1);
}

// Launch arguments with the switches Electron or its wrappers add removed. Wrappers can place them
// anywhere, so everything after `--` is kept as the CLI's own operands.
export function getDesktopLaunchArgs(input: { argv: string[]; isDefaultApp: boolean }): string[] {
  const args = getRawLaunchArgs(input);
  const terminator = args.indexOf("--");
  const end = terminator === -1 ? args.length : terminator;
  return [...args.slice(0, end).filter((arg) => !isElectronSwitch(arg)), ...args.slice(end)];
}

// The Linux launcher puts a terminator before the CLI command. Keep its entire payload.
export function getDesktopCliArgs(input: { argv: string[]; isDefaultApp: boolean }): string[] {
  const args = getRawLaunchArgs(input);
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") return args.slice(index + 1);
    if (arg === "--ozone-platform" || arg === "--ozone-platform-hint") {
      const value = args[index + 1];
      if (value && !value.startsWith("-")) index++;
      continue;
    }
    if (!isElectronSwitch(arg)) break;
  }
  // Without the launcher terminator, keep stripping Electron-injected switches for
  // older wrappers. Agent send's required --prompt value can itself look like one.
  const cliArgs: string[] = [];
  for (; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") return [...cliArgs, ...args.slice(index)];
    if (isElectronSwitch(arg)) continue;
    cliArgs.push(arg);
    if (arg === "--prompt" && index + 1 < args.length) cliArgs.push(args[++index]!);
  }
  return cliArgs;
}
