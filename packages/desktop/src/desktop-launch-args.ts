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

export function getDesktopLaunchArgs(input: { argv: string[]; isDefaultApp: boolean }): string[] {
  const firstArg = skipElectronSwitches(input.argv, 1);
  // Electron retains switches before the development entrypoint. Wrappers can also add them after it.
  const start = input.isDefaultApp ? skipElectronSwitches(input.argv, firstArg + 1) : firstArg;
  return input.argv.slice(start);
}
