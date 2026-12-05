const ELECTRON_ARG_PREFIXES = [
  "-psn_",
  "--class=",
  "--inspect=",
  "--ozone-platform=",
  "--remote-debugging-address=",
  "--remote-debugging-port=",
];
const ELECTRON_ARGS = new Set(["--allow-file-access-from-files", "--disable-gpu", "--no-sandbox"]);

export function getDesktopLaunchArgs(input: { argv: string[]; isDefaultApp: boolean }): string[] {
  const args = input.argv
    .slice(1)
    .filter(
      (arg) =>
        !ELECTRON_ARGS.has(arg) && !ELECTRON_ARG_PREFIXES.some((prefix) => arg.startsWith(prefix)),
    );

  // Electron retains switches passed before its application entrypoint in process.argv.
  return input.isDefaultApp ? args.slice(1) : args;
}
