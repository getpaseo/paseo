import { expect } from "vitest";

export function rpcEnvCommand(provider: "pi" | "omp"): string[] {
  const source = `
      const readline = require("node:readline");
      if (process.argv.includes("--ready")) console.log(JSON.stringify({ type: "ready" }));
      readline.createInterface({ input: process.stdin }).on("line", (line) => {
        const command = JSON.parse(line);
        const env = {
          ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? null,
          PASEO_NODE_ENV: process.env.PASEO_NODE_ENV ?? null,
        };
        console.log(JSON.stringify({ type: "response", id: command.id, success: true,
          data: { commands: [{ name: "env", description: JSON.stringify(env) }] } }));
      });
    `;
  return [process.execPath, "-e", source, "--", ...(provider === "omp" ? ["--ready"] : [])];
}

export function expectRpcEnv(commands: unknown) {
  expect(commands).toEqual([
    { name: "env", description: '{"ELECTRON_RUN_AS_NODE":"1","PASEO_NODE_ENV":null}' },
  ]);
}
