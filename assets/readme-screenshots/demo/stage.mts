// Stages the demo hosts the README screenshots come from.
//
//   npx tsx assets/readme-screenshots/demo/stage.mts
//
// Starts three in-process daemons (MacBook Pro, devbox and mac-mini) with scripted agents, sample
// pull requests and sample usage. The projects are local clones with no access to GitHub. The
// story is the one the homepage tells. Leave it running while you capture.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { DaemonClient } from "../../../packages/server/src/server/test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../../../packages/server/src/server/test-utils/paseo-daemon.js";
import {
  type AgentScript,
  ScriptedAgentClient,
  type ScriptStep,
} from "../../store-screenshots/demo/scripted-agents.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const demoRoot = process.env.DEMO_ROOT ?? path.join(repoRoot, ".dev/readme-capture");
const basePort = Number(process.env.DEMO_PORT ?? 7801);
// The commit that rebuilt the homepage. The demo workspace holds its real diff.
const HOMEPAGE_COMMIT = "27d206a0d78ff6cd18ed74a389ca40befd7b1556";

const PROVIDERS = ["claude", "codex", "opencode", "pi"] as const;
type Provider = (typeof PROVIDERS)[number];
const scripts: AgentScript[] = [];

/**
 * Moves this process's clock, so the workspaces do not all show the same age. The daemons run in
 * this process and read the same clock.
 */
const RealDate = Date;
let clockOffset = 0;
class DemoDate extends RealDate {
  constructor(...args: [] | [string | number | Date]) {
    super(...((args.length === 0 ? [DemoDate.now()] : args) as [number]));
  }
  static override now(): number {
    return RealDate.now() + clockOffset;
  }
}
globalThis.Date = DemoDate as DateConstructor;
function setClock(minutesAgo: number): void {
  clockOffset = -minutesAgo * 60_000;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Mo", "-c", "user.email=mo@paseo.sh", ...args], {
    cwd,
    encoding: "utf8",
  });
}

/** Looks like a checkout of a GitHub repository, but fetches and pushes go nowhere. */
function pretendRemote(cwd: string, repo: string): void {
  git(cwd, "config", "remote.origin.url", `https://github.com/${repo}.git`);
  git(cwd, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  git(cwd, "config", "url./dev/null.insteadOf", `https://github.com/${repo}.git`);
  git(cwd, "update-ref", "refs/remotes/origin/main", "main");
  git(cwd, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
}

function markPushed(cwd: string, branch: string): void {
  git(cwd, "update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  git(cwd, "config", `branch.${branch}.remote`, "origin");
  git(cwd, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
}

async function preparePaseo(root: string): Promise<string> {
  const repo = path.join(root, "paseo");
  execFileSync("git", ["clone", "-q", "--shared", process.env.DEMO_SOURCE ?? repoRoot, repo]);
  git(repo, "checkout", "-q", "-B", "main", `${HOMEPAGE_COMMIT}^`);
  // Worktree setup (npm ci, builds) is dropped so new worktrees open instantly.
  const config = JSON.parse(await readFile(path.join(repo, "paseo.json"), "utf8"));
  delete config.worktree;
  await writeFile(path.join(repo, "paseo.json"), `${JSON.stringify(config, null, 2)}\n`);
  git(repo, "commit", "-qam", "chore: skip worktree setup in demo");
  pretendRemote(repo, "getpaseo/paseo");
  return repo;
}

async function prepareProject(
  root: string,
  name: string,
  files: Record<string, string>,
  remote?: string,
): Promise<string> {
  const repo = path.join(root, name);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), content);
  }
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Initial commit");
  if (remote) pretendRemote(repo, remote);
  return repo;
}

const STOREFRONT_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#e8590c"/><path d="M9 13h14l-1.2 10H10.2z" fill="#fff"/><path d="M12.5 13a3.5 3.5 0 0 1 7 0" fill="none" stroke="#fff" stroke-width="2"/></svg>\n`;

async function startHost(name: string, index: number) {
  const home = path.join(demoRoot, name, "home");
  await mkdir(home, { recursive: true });
  const daemon = await createTestPaseoDaemon({
    agentClients: Object.fromEntries(
      PROVIDERS.map((provider) => [provider, new ScriptedAgentClient(provider, scripts)]),
    ),
    listen: "127.0.0.1",
    listenPort: basePort + index,
    paseoHomeRoot: home,
    mcpEnabled: false,
    cleanup: false,
    corsAllowedOrigins: ["*"],
    pluginsEnabled: true,
    plugins: {
      "demo-usage": { source: "directory", path: path.join(here, "usage"), enabled: true },
    },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.22.4",
  });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  const serverId = readFileSync(path.join(daemon.paseoHome, "server-id"), "utf8").trim();

  async function addProject(repo: string): Promise<string> {
    const added = await client.addProject(repo);
    return added.project!.projectId;
  }

  async function worktree(projectId: string, title: string, branchName: string) {
    const { workspace } = await client.createWorkspace({
      title,
      source: { kind: "worktree", projectId, action: "branch-off", baseBranch: "main", branchName },
    });
    if (!workspace) throw new Error(`No workspace for ${title}`);
    return { id: workspace.id, cwd: workspace.workspaceDirectory! };
  }

  async function agent(input: {
    provider: Provider;
    workspace: { id: string; cwd: string };
    title: string;
    script: AgentScript;
    labels?: Record<string, string>;
  }) {
    scripts.push(input.script);
    return client.createAgent({
      provider: input.provider,
      cwd: input.workspace.cwd,
      workspaceId: input.workspace.id,
      title: input.title,
      initialPrompt: input.script.prompt,
      labels: input.labels,
      ...(input.provider === "claude" ? { modeId: "auto" } : {}),
    });
  }

  return { name, daemon, client, serverId, addProject, worktree, agent };
}

const shell = (command: string, output = ""): ScriptStep => ({
  kind: "tool",
  name: "Bash",
  detail: { type: "shell", command, output, exitCode: 0 },
});
const read = (filePath: string): ScriptStep => ({
  kind: "tool",
  name: "Read",
  detail: { type: "read", filePath },
});
const edit = (filePath: string, oldString: string, newString: string): ScriptStep => ({
  kind: "tool",
  name: "Edit",
  detail: { type: "edit", filePath, oldString, newString },
});
const paseoTool = (name: string, input: Record<string, string> = {}): ScriptStep => ({
  kind: "tool",
  name: `mcp__paseo__${name}`,
  detail: { type: "unknown", input, output: null },
});
const say = (text: string): ScriptStep => ({ kind: "say", text });

const RELAY = "Fix #412: relay handshake race";
const MENU_BAR = "Fix #417: menu bar icon on macOS";
const DOCKER = "Fix #421: stale Docker setup docs";

async function main(): Promise<void> {
  await rm(demoRoot, { recursive: true, force: true });
  await mkdir(demoRoot, { recursive: true });

  // The daemons find the sample GitHub CLI before any real one.
  const bin = path.join(demoRoot, "bin");
  await mkdir(bin);
  copyFileSync(path.join(here, "gh.mjs"), path.join(bin, "gh"));
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.DEMO_GH_LOG = path.join(demoRoot, "gh-unanswered.log");

  const [macbook, devbox, macMini] = await Promise.all(
    ["macbook", "devbox", "mac-mini"].map(startHost),
  );
  const code = (host: { name: string }) => path.join(demoRoot, host.name, "code");
  for (const host of [macbook, devbox, macMini]) await mkdir(code(host), { recursive: true });

  const paseoOnDevbox = await devbox.addProject(await preparePaseo(code(devbox)));
  const paseoOnMacMini = await macMini.addProject(await preparePaseo(code(macMini)));
  const paseoOnMacbook = await macbook.addProject(await preparePaseo(code(macbook)));
  const storefront = await macbook.addProject(
    await prepareProject(
      code(macbook),
      "storefront",
      {
        "package.json": '{ "name": "storefront", "private": true }\n',
        "public/favicon.svg": STOREFRONT_ICON,
        "src/search.ts": "export const search = (query: string) => query.trim();\n",
        "src/cart.ts": "export const cart: string[] = [];\n",
      },
      "acme/storefront",
    ),
  );
  const dotfilesRepo = await prepareProject(code(macbook), "dotfiles", {
    "skills/review/SKILL.md": "# Review\n",
    zshrc: "export EDITOR=nvim\n",
  });
  const dotfilesProject = await macbook.addProject(dotfilesRepo);

  // Done: finished earlier and already read.
  const done: { host: typeof macbook; id: string }[] = [];
  setClock(26 * 60);
  const permissions = await devbox.worktree(
    paseoOnDevbox,
    "Design semantic permission system",
    "feat/semantic-permissions",
  );
  markPushed(permissions.cwd, "feat/semantic-permissions");
  done.push({
    host: devbox,
    id: (
      await devbox.agent({
        provider: "claude",
        workspace: permissions,
        title: "Design semantic permission system",
        script: {
          prompt: "Design the permission names.",
          steps: [say("The design is in the PR.")],
        },
      })
    ).id,
  });
  setClock(5 * 60);
  const cart = await macbook.worktree(
    storefront,
    "Keep the cart between visits",
    "fix/cart-between-visits",
  );
  await writeFile(
    path.join(cart.cwd, "src/cart.ts"),
    'const saved = localStorage.getItem("cart");\nexport const cart: string[] = saved ? JSON.parse(saved) : [];\n',
  );
  git(cart.cwd, "commit", "-qam", "Keep the cart between visits");
  markPushed(cart.cwd, "fix/cart-between-visits");
  done.push({
    host: macbook,
    id: (
      await macbook.agent({
        provider: "codex",
        workspace: cart,
        title: "Keep the cart between visits",
        script: {
          prompt: "The cart is lost on reload.",
          steps: [say("The cart now survives a reload.")],
        },
      })
    ).id,
  });
  setClock(3 * 60);
  const release = await macbook.worktree(paseoOnMacbook, "Release v0.22.4", "release/0.22.4");
  done.push({
    host: macbook,
    id: (
      await macbook.agent({
        provider: "codex",
        workspace: release,
        title: "Release v0.22.4",
        script: { prompt: "Cut 0.22.4 from main.", steps: [say("Tagged `v0.22.4`.")] },
      })
    ).id,
  });
  setClock(120);
  const dotfiles = (
    await macbook.client.createWorkspace({
      title: "skills / dotfiles",
      source: { kind: "directory", path: dotfilesRepo, projectId: dotfilesProject },
    })
  ).workspace!;
  done.push({
    host: macbook,
    id: (
      await macbook.agent({
        provider: "claude",
        workspace: { id: dotfiles.id, cwd: dotfilesRepo },
        title: "Tidy up the review skill",
        script: {
          prompt: "Tidy up my review skill.",
          steps: [say("The review skill is shorter now.")],
        },
      })
    ).id,
  });
  await macbook.client.setWorkspacePinned(dotfiles.id, true);
  await pause(3000);
  for (const { host, id } of done) await host.client.clearAgentAttention([id]);

  // Ready to review: a finished turn on another project.
  setClock(41);
  const search = await macbook.worktree(
    storefront,
    "Suggest products while typing",
    "feat/search-suggestions",
  );
  await writeFile(
    path.join(search.cwd, "src/search.ts"),
    "export async function suggest(query: string) {\n  const response = await fetch(`/api/suggest?q=${encodeURIComponent(query.trim())}`);\n  return response.json();\n}\n",
  );
  git(search.cwd, "commit", "-qam", "Suggest products while typing");
  markPushed(search.cwd, "feat/search-suggestions");
  await macbook.agent({
    provider: "codex",
    workspace: search,
    title: "Suggest products while typing",
    script: {
      prompt: "Suggest products while the customer types.",
      steps: [say("Search now suggests products after two characters.")],
    },
  });

  // Working and Needs input, outside the hero's own agents.
  setClock(28);
  const safeArea = await macMini.worktree(
    paseoOnMacMini,
    "Fix commit safe area in emulators",
    "fix/commit-safe-area",
  );
  await macMini.agent({
    provider: "claude",
    workspace: safeArea,
    title: "Fix commit safe area in emulators",
    script: {
      prompt: "The commit button sits under the home indicator in emulators.",
      keepRunning: true,
      steps: [read("packages/app/src/git/commit-sheet.tsx")],
    },
  });
  setClock(23);
  const korean = await macbook.worktree(
    paseoOnMacbook,
    "Korean translations for Settings",
    "i18n/ko-settings",
  );
  await macbook.agent({
    provider: "claude",
    workspace: korean,
    title: "Korean translations for Settings",
    script: {
      prompt: "Translate the new Settings strings into Korean and open a PR.",
      steps: [
        say("Translated 18 strings. I'll push the branch so I can open the PR."),
        {
          kind: "ask",
          name: "Bash",
          title: "Bash",
          detail: { type: "shell", command: "git push -u origin i18n/ko-settings" },
        },
      ],
    },
  });

  // Hero: the homepage workspace, with the real change on its branch.
  setClock(19);
  const homepage = await devbox.worktree(paseoOnDevbox, "Paseo homepage", "feat/homepage");
  git(homepage.cwd, "cherry-pick", HOMEPAGE_COMMIT);
  markPushed(homepage.cwd, "feat/homepage");
  // Vite serves files from the workspace only, so it gets its own copy of the installed packages.
  const copy = process.platform === "darwin" ? ["-cR"] : ["-R", "--reflink=auto"];
  const installed = ["node_modules", "packages/website/node_modules", "packages/protocol/dist"];
  for (const directory of installed.filter((entry) => existsSync(path.join(repoRoot, entry)))) {
    execFileSync("cp", [
      ...copy,
      path.join(repoRoot, directory),
      path.join(homepage.cwd, directory),
    ]);
  }

  const terminal = (title: string, directory: string) =>
    devbox.client.createTerminal(path.join(homepage.cwd, directory), title, undefined, {
      workspaceId: homepage.id,
      command: "/usr/bin/env",
      args: [
        `DEMO_TITLE=${title}`,
        "NODE_OPTIONS=",
        "NODE_NO_WARNINGS=1",
        "GIT_PAGER=cat",
        "BASH_SILENCE_DEPRECATION_WARNING=1",
        "bash",
        "--rcfile",
        path.join(here, "terminal-rc.sh"),
        "-i",
      ],
    });
  const type = (terminalId: string, line: string) =>
    devbox.client.sendTerminalInput(terminalId, { type: "input", data: `${line}\r` });

  await devbox.agent({
    provider: "codex",
    workspace: homepage,
    title: "Codex",
    script: {
      prompt: "Review the homepage copy for claims we cannot back up.",
      keepRunning: true,
      steps: [
        shell('rg -n "fastest|best|only" packages/website/src/i18n/resources/en.json'),
        say("The hero and the phones section are backed by the docs. Next is the plugins section."),
        read("public-docs/plugins/index.md"),
      ],
    },
  });
  const orchestrator = await devbox.agent({
    provider: "claude",
    workspace: homepage,
    title: "Claude Code",
    script: {
      prompt: "The homepage is ready to ship. Fix the issues labeled ready too, one worktree each.",
      stepDelayMs: 3_000,
      steps: [
        edit(
          "packages/website/src/i18n/resources/en.json",
          '"title": "Open source coding agents app"',
          '"title": "The agentic development<br/>environment"',
        ),
        shell("npx vitest run packages/website/src", "Tests  passed\n"),
        shell("gh pr create --fill", "https://github.com/getpaseo/paseo/pull/3981\n"),
        say(
          "The homepage is in [#3981](https://github.com/getpaseo/paseo/pull/3981) and all checks have passed. Next, the ready issues.",
        ),
        shell("gh issue list --label ready", "412\n417\n421\n"),
        paseoTool("list_profiles"),
        say(
          [
            "Three issues are ready. I picked an agent for each from your profiles:",
            "",
            "- **#412** relay handshake race: Codex with GPT-5.6-Sol, because it is the hard one",
            "- **#417** menu bar icon: OpenCode with Kimi K3 on your mac-mini, because it needs macOS",
            "- **#421** stale Docker docs: Pi with GLM-5.2",
          ].join("\n"),
        ),
        paseoTool("create_agent", { title: RELAY, provider: "codex/gpt-5.6-sol" }),
        paseoTool("create_agent", { title: MENU_BAR, provider: "opencode/moonshot/kimi-k3" }),
        paseoTool("create_agent", { title: DOCKER, provider: "pi/zai/glm-5.2" }),
        say("All three are running. Paseo will notify me when each one finishes."),
      ],
    },
  });
  // The turn takes 40 real seconds and reports about 12 minutes.
  await pause(10_000);
  setClock(8);
  await pause(24_000);

  // The three agents the hero agent started, each in its own worktree.
  const labels = parentAddressLabels({ serverId: devbox.serverId, agentId: orchestrator.id });
  setClock(7);
  const relay = await devbox.worktree(paseoOnDevbox, RELAY, "fix/relay-handshake-race");
  await devbox.agent({
    provider: "codex",
    workspace: relay,
    title: RELAY,
    labels,
    script: {
      prompt: "Fix #412.",
      keepRunning: true,
      steps: [read("packages/relay/src/encrypted-channel.ts")],
    },
  });
  setClock(6);
  const menuBar = await macMini.worktree(paseoOnMacMini, MENU_BAR, "fix/menu-bar-icon");
  await macMini.agent({
    provider: "opencode",
    workspace: menuBar,
    title: MENU_BAR,
    labels,
    script: {
      prompt: "Fix #417.",
      keepRunning: true,
      steps: [read("packages/desktop/src/main.ts")],
    },
  });
  setClock(5);
  const docker = await devbox.worktree(paseoOnDevbox, DOCKER, "docs/docker-setup");
  await devbox.agent({
    provider: "pi",
    workspace: docker,
    title: DOCKER,
    labels,
    script: { prompt: "Fix #421.", keepRunning: true, steps: [read("docs/docker.md")] },
  });

  setClock(0);
  const editor = (await terminal("hero.tsx", "packages/website/src/components/landing/internal"))
    .terminal!.id;
  const devServer = (await terminal("npm run dev", "packages/website")).terminal!.id;
  const tests = (await terminal("tests", ".")).terminal!.id;
  await pause(1500);
  // Vite prints the machine's network addresses unless it binds to localhost only.
  type(devServer, "npm run dev -- --host localhost --port 3000");
  type(editor, `vim -u ${path.join(here, "vimrc")} hero.tsx`);
  // The first lines vitest prints hold the checkout's path.
  type(tests, "npx vitest run packages/website/src/components | tail -n +4");
  await pause(15_000);
  type(tests, "git diff --shortstat main");

  const hosts = [
    { label: "MacBook Pro", host: macbook },
    { label: "devbox", host: devbox },
    { label: "mac-mini", host: macMini },
  ].map(({ label, host }) => ({ label, port: host.daemon.port, serverId: host.serverId }));
  const state = {
    hosts,
    hero: {
      serverId: devbox.serverId,
      workspaceId: homepage.id,
      agentId: orchestrator.id,
      cwd: homepage.cwd,
    },
    terminals: { devServer, tests, editor },
  };
  await writeFile(path.join(demoRoot, "state.json"), `${JSON.stringify(state, null, 2)}\n`);
  console.log(`READY ${path.join(demoRoot, "state.json")}`);

  const stop = async () => {
    for (const { client, daemon } of [macbook, devbox, macMini]) {
      await client.close();
      await daemon.close();
    }
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
