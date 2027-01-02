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
// electron-updater runs the Windows installer with `--updated`, and the installer starts the app
// with it again once the update is in place.
const INSTALLER_ARGS = new Set(["--updated"]);

function isLauncherSwitch(arg: string): boolean {
  return (
    ELECTRON_ARGS.has(arg) ||
    INSTALLER_ARGS.has(arg) ||
    ELECTRON_ARG_PREFIXES.some((prefix) => arg.startsWith(prefix))
  );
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

// Launch arguments with the switches Electron, its wrappers or the installer add removed. Wrappers
// can place them anywhere, so everything after `--` is kept as the CLI's own operands.
export function getDesktopLaunchArgs(input: { argv: string[]; isDefaultApp: boolean }): string[] {
  const args = getRawLaunchArgs(input);
  const terminator = args.indexOf("--");
  const end = terminator === -1 ? args.length : terminator;
  return [...args.slice(0, end).filter((arg) => !isLauncherSwitch(arg)), ...args.slice(end)];
}
