import type { AccessAuthMethod } from "./index.js";

/**
 * What a login rests on: something of its own (a saved sign-in, an external account, the host
 * machine), the host password, or a host that lets anyone in.
 */
export type LoginStanding = "protected" | "password" | "unprotected";

interface Login {
  authMethod?: AccessAuthMethod;
  credentialId?: string | null;
}

/** Whether an admitted login rests on something other than the daemon password. */
export function loginSurvivesPasswordChange(login: Login): boolean {
  return (
    login.authMethod === "local_credential" ||
    login.authMethod === "hub" ||
    // An enrolled device signed in with its key, so the password is not what admitted it.
    Boolean(login.credentialId)
  );
}

export function loginStandingOf(login: Login): LoginStanding {
  if (login.authMethod === "plugin" || loginSurvivesPasswordChange(login)) return "protected";
  return login.authMethod === "unprotected" ? "unprotected" : "password";
}
