const ELECTRON_ARG_PREFIXES = [
  "-psn_",
  "--class=",
  "--force-device-scale-factor=",
  "--inspect=",
  "--ozone-platform=",
  "--remote-debugging-address=",
  "--remote-debugging-port=",
];
const ELECTRON_ARGS = new Set(["--allow-file-access-from-files", "--disable-gpu", "--no-sandbox"]);

function skipElectronSwitches(args: string[], start: number): number {
  let index = start;
  while (index < args.length) {
    const arg = args[index]!;
    if (
      !ELECTRON_ARGS.has(arg) &&
      !ELECTRON_ARG_PREFIXES.some((prefix) => arg.startsWith(prefix))
    ) {
      break;
    }
    index += 1;
  }
  return index;
}

// Everything after the executable (and, for the development app, its entrypoint).
export function getRawLaunchArgs(input: { argv: string[]; isDefaultApp: boolean }): string[] {
  if (!input.isDefaultApp) {
    return input.argv.slice(1);
  }
  // Electron retains switches before the development entrypoint; the entrypoint is the first non-switch argument.
  const entrypoint = input.argv.findIndex((arg, index) => index > 0 && !arg.startsWith("-"));
  return entrypoint === -1 ? [] : input.argv.slice(entrypoint + 1);
}

export function getDesktopLaunchArgs(input: { argv: string[]; isDefaultApp: boolean }): string[] {
  const args = getRawLaunchArgs(input);
  // Wrappers can add Electron switches after the entrypoint.
  return args.slice(skipElectronSwitches(args, 0));
}
