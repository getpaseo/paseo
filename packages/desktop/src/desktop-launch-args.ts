const LAUNCHER_SWITCH_PREFIXES = [
  "-psn_",
  "--class=",
  "--force-device-scale-factor=",
  "--inspect=",
  "--ozone-platform=",
  "--remote-debugging-address=",
  "--remote-debugging-port=",
];
const LAUNCHER_SWITCHES = new Set([
  "--allow-file-access-from-files",
  "--disable-gpu",
  "--no-sandbox",
  "--updated", // NSIS adds this when relaunching the app after a Windows update.
]);

function isLauncherSwitch(arg: string): boolean {
  return (
    LAUNCHER_SWITCHES.has(arg) || LAUNCHER_SWITCH_PREFIXES.some((prefix) => arg.startsWith(prefix))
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

// Launchers can insert switches anywhere before `--`. Everything after it belongs to the CLI.
export function getDesktopLaunchArgs(input: { argv: string[]; isDefaultApp: boolean }): string[] {
  const args = getRawLaunchArgs(input);
  const terminator = args.indexOf("--");
  const end = terminator === -1 ? args.length : terminator;
  return [...args.slice(0, end).filter((arg) => !isLauncherSwitch(arg)), ...args.slice(end)];
}
