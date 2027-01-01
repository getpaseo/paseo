import type { TFunction } from "i18next";
import type { ForgeAuthState } from "@getpaseo/protocol/messages";
import type { ForgeSetupSurface } from "@getpaseo/protocol/forge-manifest";
import type { ClientForgeHostSnapshot } from "@/git/client-forge-registry";
import { buildForgeSignInCommand, getForgePresentation, type Forge } from "@/git/forge";

export type ForgeSetupAction = "install_cli" | "sign_in" | null;

export function computeForgeSetupAction(input: {
  forge: Forge;
  forgeProvidersSupported: boolean;
  authState: ForgeAuthState | undefined;
}): ForgeSetupAction {
  if (input.forge !== "github" && !input.forgeProvidersSupported) return null;
  if (input.authState === "cli_missing") return "install_cli";
  if (input.authState === "unauthenticated") return "sign_in";
  return null;
}

export interface ForgeSetupGuidance {
  message: string;
  setup: ForgeSetupSurface | null;
}

export function buildForgeSetupGuidance(input: {
  action: ForgeSetupAction;
  forge: Forge;
  host: string | null;
  clientForgeHost: ClientForgeHostSnapshot;
  t: TFunction;
}): ForgeSetupGuidance | null {
  if (!input.action) return null;
  const { brandLabel, signInCli, setup } = getForgePresentation(input.forge, input.clientForgeHost);
  if (signInCli === null) {
    return setup
      ? { message: input.t("workspace.git.forgeSetup.openSettings", { brand: brandLabel }), setup }
      : {
          message: input.t("workspace.git.forgeSetup.generic", { brand: brandLabel }),
          setup: null,
        };
  }
  if (input.action === "install_cli") {
    return {
      message: input.t("workspace.git.forgeSetup.installCli", {
        cli: signInCli,
        brand: brandLabel,
      }),
      setup: null,
    };
  }
  const command = buildForgeSignInCommand(input.forge, input.host, input.clientForgeHost);
  return {
    message: input.t("workspace.git.forgeSetup.signIn", { command, brand: brandLabel }),
    setup: null,
  };
}
