import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";
import { ownerEndpoint } from "./owner-endpoint.js";
import { listenForOwner } from "./owner-listener.js";

test("the owner listener enforces user-only access and releases its endpoint", async () => {
  const home = await mkdtemp(join(tmpdir(), "owner-test-"));
  const path = ownerEndpoint(home);
  const windows = process.platform === "win32";
  try {
    if (!windows) {
      await writeFile(path, "keep");
      await expect(listenForOwner(home, createServer())).rejects.toThrow("non-socket");
      expect(await readFile(path, "utf8")).toBe("keep");
      await rm(path);
      execFileSync(process.execPath, [
        "-e",
        "require('node:net').createServer().listen(process.argv[1],()=>process.exit(0))",
        path,
      ]);
    }
    const close = await listenForOwner(home, createServer());
    try {
      if (windows) {
        const acl = execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `
 $ErrorActionPreference='Stop'
 $pipe=[IO.Pipes.NamedPipeClientStream]::new('.', '${path.slice(9)}', [IO.Pipes.PipeDirection]::InOut)
 try {
 $pipe.Connect(3000)
 $rules=$pipe.GetAccessControl().GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
 if($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value){throw 'unexpected pipe permissions'}
 'ok'
 }finally{$pipe.Dispose()}
 `,
          ],
          { encoding: "utf8" },
        );
        expect(acl.trim()).toBe("ok");
      } else {
        await expect(listenForOwner(home, createServer())).rejects.toThrow("in use");
        expect((await stat(path)).mode & 0o777).toBe(0o600);
      }
    } finally {
      await close();
    }
    if (!windows) await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
