import type { ProviderInstallation } from "@getpaseo/protocol/messages";

/**
 * Whether the host can log the provider in: it has a login of its own and is installed. A provider
 * without one, such as a custom ACP provider, gets no Log in action, only its error.
 */
export function providerCanLogIn(installation: ProviderInstallation | null | undefined): boolean {
  return installation?.canLogin === true && installation.inspection?.status === "installed";
}
