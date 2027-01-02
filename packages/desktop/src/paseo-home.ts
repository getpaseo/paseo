import { resolvePaseoHome } from "@getpaseo/server/daemon-files";
import { loginShellEnv } from "./login-shell-env.js";

/** The user's shell startup files can set `PASEO_HOME`, so the home is known only after them. */
export async function getPaseoHome(): Promise<string> {
  return resolvePaseoHome(await loginShellEnv.whenReady());
}
