import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import executable from "electron";
import { _electron as electron, expect } from "playwright/test";

const root = await mkdtemp(path.join(tmpdir(), "paseo-second-instance-"));
const main = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const script = path.join(root, "main.cjs");
const marker = path.join(root, "before-quit");
const env = {
  ...process.env,
  HOME: root,
  PASEO_HOME: path.join(root, "home"),
  PASEO_TEST_APP_NAME: "PaseoLockTest",
  PASEO_ELECTRON_USER_DATA_DIR: root,
  PASEO_DISABLE_SINGLE_INSTANCE_LOCK: "0",
};
delete env.ELECTRON_RUN_AS_NODE;
delete env.PASEO_DESKTOP_CLI;
let primary;
try {
  await writeFile(
    script,
    `
 const {app}=require("electron");
 app.setPath("userData",process.env.PASEO_ELECTRON_USER_DATA_DIR);
 if(process.env.SECOND_LAUNCH){
   app.on("before-quit",()=>require("node:fs").writeFileSync(${JSON.stringify(marker)},"quit"));
   require(${JSON.stringify(main)});
 } else {
   if(!app.requestSingleInstanceLock()) throw new Error("Failed to acquire test lock");
   app.on("second-instance",()=>{global.received=true;});
 }
 `,
  );
  primary = await electron.launch({ args: [script], env, timeout: 15000 });
  await promisify(execFile)(executable, [script], {
    env: { ...env, SECOND_LAUNCH: "1" },
    timeout: 15000,
  });
  await expect.poll(() => primary.evaluate(() => globalThis.received)).toBe(true);
  expect(existsSync(marker)).toBe(false);
} finally {
  await primary?.close();
  await rm(root, { recursive: true, force: true });
}
