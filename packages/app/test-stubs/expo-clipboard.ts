// The package ships JSX in .js files, which the dependency optimizer cannot parse. This keeps the
// last written string so a test can read back what a surface copied.
let clipboard = "";
let refusesNextWrite = false;

/** The web package resolves `false`, without throwing, when the browser refuses a write. */
export function refuseNextWrite(): void {
  refusesNextWrite = true;
}

export async function setStringAsync(text: string): Promise<boolean> {
  if (refusesNextWrite) {
    refusesNextWrite = false;
    return false;
  }
  clipboard = text;
  return true;
}
export async function getStringAsync(): Promise<string> {
  return clipboard;
}
export async function hasStringAsync(): Promise<boolean> {
  return clipboard.length > 0;
}
