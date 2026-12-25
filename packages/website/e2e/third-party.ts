import { readFileSync } from "node:fs";
import type { BrowserContext } from "playwright/test";

// A 1x1 gray PNG.
const IMAGE = {
  contentType: "image/png",
  body: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAABAAAAAQBPJcTWAAAADElEQVR4nGNsaGgAAAMIAYKGLCvCAAAAAElFTkSuQmCC",
    "base64",
  ),
};

// 60 s of black 16x16 VP8 with no audio, long enough not to end while a test watches it play.
// ffmpeg -f lavfi -i color=c=black:s=16x16:r=1 -t 60 -c:v libvpx -b:v 1k -an -bitexact <file>
const VIDEO = {
  contentType: "video/webm",
  body: readFileSync(new URL("./stand-in-video.fixture.webm", import.meta.url)),
};

/**
 * Keeps the browser off other people's servers, so a slow or failing host cannot fail a test.
 * The registry fixture's media get small stand-ins; every other outside request is refused.
 *
 * Card thumbnails are on this list although their URL is local: the website server answers them by
 * downloading the screenshot from its host. Call `request.get` to reach that route for real.
 */
export async function standInForThirdParties(context: BrowserContext, baseURL: string) {
  const site = new URL(baseURL);
  // Playwright tries the route registered last first, so the refusal goes first.
  await context.route(
    (url) => url.hostname !== site.hostname,
    (route) => route.abort(),
  );
  await context.route("https://raw.githubusercontent.com/**/*.png", (route) =>
    route.fulfill(IMAGE),
  );
  await context.route("https://raw.githubusercontent.com/**/*.webm", (route) =>
    route.fulfill(VIDEO),
  );
  await context.route(`${site.origin}/plugins/thumb/**`, (route) => route.fulfill(IMAGE));
}
