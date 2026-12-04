import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderInstallation } from "@getpaseo/plugin/server/provider";

const homepage = "https://github.com/deepseek-ai/deepseek-harness";

export function createDshInstallation(): ProviderInstallation {
  return {
    installUrl: homepage,
    updateUrl: homepage,
    async inspect({ launch, signal }) {
      if (!launch?.resolved) return { status: "not_installed" };
      const profile = launch.args.indexOf("--profile");
      const args = profile === -1 ? launch.args : launch.args.slice(0, profile);
      const { stdout } = await execCommand(launch.command, [...args, "--version"], {
        env: launch.env,
        timeout: 5000,
        maxBuffer: 8192,
        signal,
      });
      const firstLine = stdout.trim().split("\n")[0]?.trim();
      const version = /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? firstLine;
      return version ? { status: "installed", version } : { status: "installed" };
    },
  };
}
