import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { findWindowsCommand } from "./windows-command.js";

// cmd.exe resets a UNC cwd to the Windows directory. Match entire npm
// cmd-shim templates, never just the last command of a custom script.
const header = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
`;

function readShim(file: string): string | undefined {
  if (!/^[a-z]:[\\/].+\.cmd$/i.test(file)) return;
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 4096) return;
  const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  return text.startsWith(header) ? text.slice(header.length) : undefined;
}

function entryPoint(file: string, body: string): string | undefined {
  const relative = body.match(/^"%dp0%\\(node_modules\\(?:[@\w.-]+\\)*[\w.-]+)" +%\*\n$/)?.[1];
  if (!relative || relative.split("\\").some((part) => part.endsWith("."))) return;
  const target = join(dirname(file), relative);
  return statSync(target, { throwIfNoEntry: false })?.isFile() ? target : undefined;
}

function nativeTarget(file: string, body: string): string | undefined {
  if (!body.endsWith('.exe"   %*\n')) return;
  return entryPoint(file, body);
}

// Leave ambiguous search paths to cmd rather than skipping an earlier runtime.
function findRuntime(runtime: string, env: NodeJS.ProcessEnv): string | undefined {
  const keys = Object.keys(env);
  const extensions = keys.filter((key) => /^pathext$/i.test(key));
  const paths = keys.filter((key) => /^path$/i.test(key));
  if (paths.length !== 1 || extensions.length > 1) return;
  const path = env[paths[0]];
  if (!path || path.includes('"')) return;
  for (const directory of path.split(";")) {
    if (!/^[a-z]:[\\/]/i.test(directory) || directory.trim() !== directory) return;
    const match = findWindowsCommand(runtime, { PATHEXT: env[extensions[0]], PATH: directory });
    if (match) return match;
  }
}

export function resolveUncNpmShim(
  file: string,
  env: NodeJS.ProcessEnv,
  cwd: string | URL | undefined,
  shell: string | boolean | undefined,
): [string, ...string[]] | undefined {
  if (shell || typeof cwd !== "string" || !/^[\\/]{2}(?![.?][\\/])[^\\/]+[\\/][^\\/]+/.test(cwd))
    return;
  try {
    const body = readShim(file);
    if (!body) return;
    const native = nativeTarget(file, body);
    if (native) return [native];
    const runtime = body.match(/^\nIF EXIST "%dp0%\\(node|bun)\.exe"/)?.[1];
    if (!runtime) return;
    const prefix = `
IF EXIST "%dp0%\\${runtime}.exe" (
  SET "_prog=%dp0%\\${runtime}.exe"
) ELSE (
  SET "_prog=${runtime}"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  `;
    if (!body.startsWith(prefix) || !/\.[cm]?js" %\*\n$/.test(body)) return;
    const script = entryPoint(file, body.slice(prefix.length));
    if (!script) return;
    const sibling = join(dirname(file), runtime + ".exe");
    if (statSync(sibling, { throwIfNoEntry: false })?.isFile()) return [sibling, script];
    const binary = findRuntime(runtime, env);
    if (!binary) return;
    if (/\.exe$/i.test(binary)) return [binary, script];
    // Bun itself can be installed by npm. Do not follow arbitrary script chains.
    const exe = nativeTarget(binary, readShim(binary) ?? "");
    if (exe) return [exe, script];
  } catch {
    // An unreadable or stale shim must keep normal command processing.
    return;
  }
}
