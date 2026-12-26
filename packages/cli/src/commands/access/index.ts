import { Command } from "commander";
import { withOutput } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import {
  runDisableCommand,
  runEnableCommand,
  runInviteCommand,
  runListCommand,
  runRequireRelayInvitesCommand,
  runRevokeCommand,
  runStatusCommand,
} from "./commands.js";

export function createAccessCommand(): Command {
  const access = new Command("access").description(
    "Manage access control, accounts, devices, and invitations",
  );

  addJsonAndDaemonHostOptions(
    access
      .command("status")
      .description("Show whether access control is on and which account you are"),
  ).action(withOutput(runStatusCommand));

  addJsonAndDaemonHostOptions(
    access
      .command("enable")
      .description(
        "Turn access control on: a device needs an invite or the host password to get in",
      ),
  ).action(withOutput(runEnableCommand));

  addJsonAndDaemonHostOptions(
    access
      .command("disable")
      .description(
        "Turn access control off. The relay stays invite-only and a host password stays required",
      ),
  ).action(withOutput(runDisableCommand));

  addJsonAndDaemonHostOptions(
    access
      .command("require-relay-invites")
      .description("Require invites over the relay; direct connections stay as they are. One-way"),
  ).action(withOutput(runRequireRelayInvitesCommand));

  addJsonAndDaemonHostOptions(
    access
      .command("invite")
      .description("Create a single-use invitation for a teammate or one more of your devices")
      .option("--account <name>", "Invite a new person under this name")
      .option("--add-device <accountId>", "Invite one more device onto an existing account")
      .option("--role <role>", "Role for a new account: collaborator (default) or owner")
      .option(
        "--expires <duration>",
        "How long the invite stays valid, e.g. 10m, 2h (default: 24h)",
      ),
  ).action(withOutput(runInviteCommand));

  addJsonAndDaemonHostOptions(
    access.command("ls").description("List accounts, their devices, and pending invitations"),
  ).action(withOutput(runListCommand));

  addJsonAndDaemonHostOptions(
    access
      .command("revoke")
      .description("Revoke an account (acc_), a device (cred_), or an invitation (inv_)")
      .argument("<id>", "Account, device, or invitation id from paseo access ls"),
  ).action(withOutput(runRevokeCommand));

  return access;
}
