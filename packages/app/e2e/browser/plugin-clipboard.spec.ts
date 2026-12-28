import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { expect, test } from "@playwright/test";

const clipboardModule = stripTypeScriptTypes(
  readFileSync(path.join(__dirname, "../../src/plugins/react-native/clipboard.web.ts"), "utf8"),
);
const text = "Paseo ✓ 中文\nsecond line";

const server = createServer((request, response) => {
  if (request.url === "/clipboard.js") {
    response.writeHead(200, { "Content-Type": "text/javascript" }).end(clipboardModule);
    return;
  }

  response
    .writeHead(200, { "Content-Type": "text/html" })
    .end(
      [
        '<meta charset="utf-8">',
        '<button>Copy</button><textarea aria-label="Pasted text"></textarea><output></output>',
        '<script type="module">',
        'import { copyText } from "./clipboard.js";',
        'const button = document.querySelector("button");',
        'const status = document.querySelector("output");',
        'button.addEventListener("click", async () => {',
        "  try { await copyText(" + JSON.stringify(text) + '); status.textContent = "Copied"; }',
        "  catch (error) { status.textContent = error.message; }",
        "});",
        'status.textContent = "Ready";',
        "</script>",
      ].join("\n"),
    );
});

let port: number;

test.use({
  launchOptions: {
    executablePath: process.env.PASEO_TEST_CHROMIUM_PATH,
    args: ["--host-resolver-rules=MAP paseo-clipboard.test 127.0.0.1", "--no-proxy-server"],
  },
});

test.beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  port = address.port;
});

test.afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
});

test("copies plugin text over plain HTTP without the Clipboard API", async ({ page }) => {
  await page.goto("http://paseo-clipboard.test:" + port);
  await expect(page.locator("output")).toHaveText("Ready");
  expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
  expect(await page.evaluate(() => typeof navigator.clipboard)).toBe("undefined");

  const copyButton = page.getByRole("button", { name: "Copy" });
  await copyButton.click();
  await expect(page.locator("output")).toHaveText("Copied");
  await expect(copyButton).toBeFocused();
  await expect(page.locator("textarea")).toHaveCount(1);

  const pastedText = page.getByRole("textbox", { name: "Pasted text" });
  await pastedText.focus();
  await pastedText.press("ControlOrMeta+v");
  await expect(pastedText).toHaveValue(text);
});
