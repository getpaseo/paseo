import { Command } from "commander";
import { withOutput } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import {
  runInviteCommand,
  runListCommand,
  runProtectCommand,
  runRevokeCommand,
  runStatusCommand,
} from "./commands.js";

export function createAccessCommand(): Command {
  const access = new Command("access").description(
    "Protect the daemon and manage accounts, devices, and invitations",
  );

  addJsonAndDaemonHostOptions(
    access
      .command("status")
      .description("Show whether the daemon is protected and which account you are"),
  ).action(withOutput(runStatusCommand));

  addJsonAndDaemonHostOptions(
    access
      .command("protect")
      .description(
        "Admit only paired devices and invitations; a daemon password is separate and keeps working",
      )
      .option(
        "--off",
        "Turn protection off; clients no longer need to be paired (a daemon password is unaffected)",
      )
      .option(
        "--relay-only",
        "Leave direct connections open and require pairing only through the relay",
      ),
  ).action(withOutput(runProtectCommand));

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
