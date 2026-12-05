import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { expect } from "@playwright/test";

// Two servers on different ports. The page loads from 127.0.0.1, so a frame from localhost is a
// different site and Chromium runs it out of process; a frame from 127.0.0.1 on the other port is
// cross-origin but same-site, so it shares the page's process (as pay.ebay.com does on ebay.com).
async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, port: server.address().port };
}

function html(response, body) {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(`<!doctype html>${body}`);
}

// One frame per case the review of #5656 reproduced. Each records what it received in an <output>,
// so the accessible names its refs are fingerprinted by never change.
const REGRESSION_FRAMES = {
  "/alpha": `<title>Alpha</title><body style="margin:0">
    <button onclick="result.textContent = 'Alpha clicked'">Alpha button</button>
    <output id="result"></output></body>`,
  "/beta": `<title>Beta</title><body style="margin:0">
    <button onclick="result.textContent = 'Beta clicked'">Beta button</button>
    <output id="result"></output></body>`,
  "/mirror": `<title>Mirror</title><body style="margin:0;display:flex;justify-content:space-between">
    <button style="width:120px" onclick="result.textContent = 'Left clicked'">Left side</button>
    <output id="result"></output>
    <button style="width:120px" onclick="result.textContent = 'Right clicked'">Right side</button></body>`,
  "/keys": `<title>Keys</title><body style="margin:0">
    <input aria-label="Key log input"
      onkeydown="log.textContent += event.key + ':' + event.code + ':' + event.keyCode + ' '">
    <output id="log"></output></body>`,
  "/focus": `<title>Focus</title><body style="margin:0">
    <input aria-label="Search suggestions"
      onfocus="popup.hidden = false" onblur="popup.hidden = true; blurs.value = Number(blurs.value) + 1">
    <div id="popup" hidden>Suggestions</div><output id="blurs">0</output></body>`,
  "/drag": `<title>Drag</title><body style="margin:0;height:1500px;position:relative">
    <div role="button" aria-label="Drag source" style="width:120px;height:40px;background:#ccc"
      onmousedown="window.dragging = true; log.textContent = 'pressed'"
      onclick="clicks.value = Number(clicks.value) + 1">Source</div>
    <output id="log"></output><output id="clicks">0</output>
    <div role="button" aria-label="Capture source"
      style="position:absolute;left:140px;top:0;width:120px;height:40px;background:#cce"
      onpointerdown="this.setPointerCapture(event.pointerId); document.getElementById('capture-target').remove()"
      onclick="captureClicks.value = Number(captureClicks.value) + 1">Capture</div>
    <output id="captureClicks">0</output>
    <div id="capture-target" role="button" aria-label="Capture target"
      style="position:absolute;top:400px;width:120px;height:40px;background:#c99">Capture target</div>
    <div id="open-capture" role="button" aria-label="Open capture source"
      style="position:absolute;left:280px;top:0;width:100px;height:40px"></div>
    <div id="closed-capture" role="button" aria-label="Closed capture source"
      style="position:absolute;left:280px;top:50px;width:100px;height:40px"></div>
    <output id="openClicks">0</output><output id="closedClicks">0</output>
    <div id="open-capture-target" role="button" aria-label="Open capture target"
      style="position:absolute;top:460px;width:120px;height:40px;background:#c99">Open target</div>
    <div id="closed-capture-target" role="button" aria-label="Closed capture target"
      style="position:absolute;top:520px;width:120px;height:40px;background:#c99">Closed target</div>
    <script>
      // A shadow-DOM child captures the pointer and removes the drop target on pointerdown.
      for (const mode of ['open', 'closed']) {
        const host = document.getElementById(mode + '-capture');
        const clicks = document.getElementById(mode + 'Clicks');
        host.onclick = () => { clicks.value = Number(clicks.value) + 1; };
        const inner = document.createElement('div');
        inner.style.cssText = 'width:100px;height:40px;background:#ddf';
        inner.onpointerdown = (event) => {
          inner.setPointerCapture(event.pointerId);
          document.getElementById(mode + '-capture-target').remove();
        };
        host.attachShadow({ mode }).append(inner);
      }
    </script>
    <div id="target" role="button" aria-label="Drop target"
      style="position:absolute;top:1200px;width:120px;height:40px;background:#9c9">Target</div>
    <script>
      document.addEventListener('mouseup', (event) => {
        log.textContent = window.dragging && target.contains(event.target) ? 'dropped' : 'missed';
        window.dragging = false;
      });
    </script></body>`,
  "/hidden": `<title>Hidden</title><body style="margin:0">
    <button onclick="result.textContent = 'Hidden clicked'">Hidden pay</button>
    <output id="result"></output></body>`,
  "/zoom": `<title>Zoom</title><body style="margin:0;display:flex">
    <button style="width:100px" onclick="result.textContent = 'First clicked'">First</button>
    <button style="width:100px" onclick="result.textContent = 'Second clicked'">Second</button>
    <output id="result"></output></body>`,
  "/shadow": `<title>Shadow</title><body style="margin:0"><input aria-label="Shadow input"></body>`,
  // Holds the snapshot walk inside this frame on a synchronous request whose server tells the
  // page to navigate, then answers late, so the page navigates while the walk is still here.
  "/trap": `<title>Trap</title><body style="margin:0"><button>Trap button</button><script>
    const computedStyle = window.getComputedStyle;
    let sprung = false;
    window.getComputedStyle = function (...args) {
      if (!sprung) {
        sprung = true;
        try {
          const request = new XMLHttpRequest();
          request.open('GET', '/spring-trap', false);
          request.send();
        } catch {}
      }
      return computedStyle.apply(this, args);
    };
  </script></body>`,
  "/closed": `<title>Closed</title><body style="margin:0"><input aria-label="Closed input"></body>`,
  "/padded": `<title>Padded</title><body style="margin:0;height:2000px">
    <button>Padded content</button></body>`,
  "/labels": `<title>Labels</title><body style="margin:0">${Array.from(
    { length: 60 },
    (_, index) => `<button aria-label="${`Label ${index} `.padEnd(2_048, "x")}">${index}</button>`,
  ).join("")}</body>`,
};

function regressionsHost(framePort) {
  const frame = (title, url, style = "") =>
    `<iframe title="${title}" src="${url}" style="display:block;width:400px;height:60px;border:0;${style}"></iframe>`;
  const oopif = (pathname) => `http://localhost:${framePort}${pathname}`;
  const sameSite = (pathname) => `http://127.0.0.1:${framePort}${pathname}`;
  return `<title>Regressions</title><body style="margin:8px;height:3000px">
    <h1>Regressions</h1>
    ${frame("Alpha frame", oopif("/alpha"))}
    ${frame("Beta frame", oopif("/beta"))}
    ${frame("Mirrored frame", sameSite("/mirror"), "transform:scaleX(-1)")}
    ${frame("Keys frame", oopif("/keys"))}
    ${frame("Focus frame", oopif("/focus"), "height:80px")}
    ${frame("Drag frame", oopif("/drag"), "height:160px")}
    ${frame("Hidden frame", oopif("/hidden"))}
    ${frame("Zoomed frame", sameSite("/zoom"), "zoom:2;width:240px;height:40px")}
    <div id="shadow-host"></div>
    <div id="closed-host"></div>
    ${frame("Padded frame", oopif("/padded"))}
    <script>
      document.getElementById('shadow-host').attachShadow({ mode: 'open' }).innerHTML =
        '<iframe title="Shadow frame" src="${oopif("/shadow")}" style="display:block;width:400px;height:40px;border:0"></iframe>';
      // Kept only so the test can focus the frame; the page itself cannot see into the root.
      window.closedRoot = document.getElementById('closed-host').attachShadow({ mode: 'closed' });
      window.closedRoot.innerHTML =
        '<iframe title="Closed frame" src="${oopif("/closed")}" style="display:block;width:400px;height:40px;border:0"></iframe>';
    </script>
  </body>`;
}

async function startIframeServers() {
  let framePort = 0;
  // Set once the trap frame's walk has started; the navigating page polls it.
  let trapSprung = false;
  const host = await listen((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/regressions") {
      html(response, regressionsHost(framePort));
      return;
    }
    if (url.pathname === "/navigating") {
      html(
        response,
        `<title>Navigating</title><body style="margin:8px"><button>Before navigation</button>
          <iframe title="Trap frame" src="http://localhost:${framePort}/trap"
            onload="this.dataset.loaded = '1'" style="display:block;width:300px;height:60px;border:0"></iframe>
          <script>
            const poll = setInterval(async () => {
              const answer = await (await fetch('/should-navigate')).text();
              if (answer === 'yes') {
                clearInterval(poll);
                location.href = '/after-navigation';
              }
            }, 25);
          </script></body>`,
      );
      return;
    }
    if (url.pathname === "/should-navigate") {
      response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
      response.end(trapSprung ? "yes" : "no");
      return;
    }
    if (url.pathname === "/after-navigation") {
      html(
        response,
        `<title>After</title><body style="margin:8px">
          <button onclick="result.textContent = 'After clicked'">After navigation</button>
          <output id="result"></output></body>`,
      );
      return;
    }
    if (url.pathname === "/labels") {
      html(
        response,
        `<title>${"Labels host ".padEnd(4_096, "x")}</title><body style="margin:8px"><h1>Labels host</h1>
          <iframe title="Labels frame" src="http://localhost:${framePort}/labels"
            style="display:block;width:400px;height:300px;border:0"></iframe></body>`,
      );
      return;
    }
    if (url.pathname === "/verify") {
      html(
        response,
        `<title>Verify</title><body style="margin:0">
          <button onclick="document.getElementById('result').textContent = 'Verified'">Verify identity</button>
          <output id="result"></output></body>`,
      );
      return;
    }
    html(
      response,
      `<title>Iframe host</title>
      <body style="margin:8px">
        <h1>Iframe host</h1>
        <button onclick="document.getElementById('result').textContent = 'Host clicked'">Host button</button>
        <output id="result"></output>
        <div>
          <iframe title="Checkout frame" src="http://localhost:${framePort}/checkout"
            style="display:block;width:560px;height:330px;border:7px solid #333;padding:11px;margin-left:33px"></iframe>
          <iframe name="ebaypay-iframe" style="display:block;width:400px;height:90px;border:0"></iframe>
          <iframe title="Same site frame" src="http://127.0.0.1:${framePort}/same-site"
            style="display:block;width:400px;height:140px;border:0"></iframe>
        </div>
        <form id="offer-form" method="post" target="ebaypay-iframe"
          action="http://localhost:${framePort}/review-offer">
          <input type="hidden" name="offer" value="42">
        </form>
        <script>document.getElementById('offer-form').submit();</script>
      </body>`,
    );
  });
  const frames = await listen((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/review-offer" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const offer = new URLSearchParams(body).get("offer");
        html(
          response,
          `<title>Review offer</title><body style="margin:0">
            <button onclick="document.getElementById('result').textContent = 'Offer ${offer} accepted'">Review offer ${offer}</button>
            <output id="result"></output></body>`,
        );
      });
      return;
    }
    if (url.pathname === "/spring-trap") {
      trapSprung = true;
      setTimeout(() => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
      }, 1_500);
      return;
    }
    const regressionFrame = REGRESSION_FRAMES[url.pathname];
    if (regressionFrame) {
      html(response, regressionFrame);
      return;
    }
    if (url.pathname === "/same-site") {
      html(
        response,
        `<title>Same site</title><body style="margin:0">
          <input aria-label="Same site note">
          <label for="same-site-file">Same site file</label><input id="same-site-file" type="file">
        </body>`,
      );
      return;
    }
    html(
      response,
      `<title>Checkout${url.search ? " (reloaded)" : ""}</title>
      <body style="margin:0;height:1600px">
        <label for="card">Card number</label>
        <input id="card" onkeydown="if (event.key === 'Enter') this.value += '[enter]'">
        <select id="country" aria-label="Country">
          <option value="US">United States</option><option value="KR">Korea</option>
        </select>
        <button onclick="document.getElementById('status').textContent =
          'Paid ' + document.getElementById('card').value + ' from ' + document.getElementById('country').value">Pay now</button>
        <p id="status">Not paid</p>
        <label for="receipt">Receipt file</label><input id="receipt" type="file">
        <iframe title="Verify frame" src="http://127.0.0.1:${host.port}/verify"
          style="display:block;width:220px;height:60px;border:3px solid #999;margin-top:6px"></iframe>
      </body>`,
    );
  });
  framePort = frames.port;
  return {
    url: `http://127.0.0.1:${host.port}/`,
    regressionsUrl: `http://127.0.0.1:${host.port}/regressions`,
    labelsUrl: `http://127.0.0.1:${host.port}/labels`,
    navigatingUrl: `http://127.0.0.1:${host.port}/navigating`,
    framePort,
    close: async () => {
      await Promise.all(
        [host.server, frames.server].map(
          (server) => new Promise((resolve) => server.close(resolve)),
        ),
      );
    },
  };
}

function findRef(snapshot, role, name) {
  const line = snapshot.split("\n").find((candidate) => candidate.includes(`${role} "${name}"`));
  const ref = line?.match(/ref=(@e\d+)/)?.[1];
  expect(ref, `Snapshot must expose ${role} "${name}":\n${snapshot}`).toBeTruthy();
  return ref;
}

function indentOf(snapshot, text) {
  const line = snapshot.split("\n").find((candidate) => candidate.includes(text));
  expect(line, `Snapshot must contain ${text}:\n${snapshot}`).toBeTruthy();
  return line.length - line.trimStart().length;
}

async function evaluateRef(call, browserId, ref, fn) {
  const result = await call("browser_evaluate", { browserId, ref, function: fn });
  return JSON.parse(result.resultJson);
}

async function snapshotWithFrames(call, browserId) {
  let snapshot = "";
  await expect
    .poll(
      async () => {
        snapshot = (await call("browser_snapshot", { browserId })).snapshot;
        return ["Pay now", "Verify identity", "Review offer 42", "Same site note"].filter(
          (text) => !snapshot.includes(text),
        );
      },
      { timeout: 15_000 },
    )
    .toEqual([]);
  return snapshot;
}

async function readFrameProcesses(evaluateMain, hostUrl) {
  return evaluateMain(`
    const { webContents } = process.mainModule.require('electron');
    const guest = webContents.getAllWebContents().find((contents) => contents.getURL() === ${JSON.stringify(hostUrl)});
    if (!guest) throw new Error('No guest shows the iframe host');
    return guest.mainFrame.framesInSubtree.map((frame) => ({
      url: frame.url,
      processId: frame.processId,
      parentProcessId: frame.parent ? frame.parent.processId : null,
    }));
  `);
}

export async function runBrowserIframesRegression({ call, client, workspaceDir, evaluateMain }) {
  const servers = await startIframeServers();
  const uploadName = "iframe-upload.txt";
  fs.writeFileSync(path.join(workspaceDir, uploadName), "uploaded into a frame");
  let browserId = null;
  try {
    ({ browserId } = await call("browser_new_tab", { url: servers.url }));
    await call("browser_wait", { browserId, text: "Iframe host", timeoutMs: 15_000 });
    const snapshot = await snapshotWithFrames(call, browserId);

    const processes = await readFrameProcesses(evaluateMain, servers.url);
    const processOf = (prefix) => processes.find((frame) => frame.url.startsWith(prefix));
    const checkoutFrame = processOf(`http://localhost:${servers.framePort}/checkout`);
    const sameSiteFrame = processOf(`http://127.0.0.1:${servers.framePort}/same-site`);
    expect(checkoutFrame.processId, "The checkout frame must be out of process").not.toBe(
      checkoutFrame.parentProcessId,
    );
    expect(sameSiteFrame.processId, "The same-site frame must share the page process").toBe(
      sameSiteFrame.parentProcessId,
    );

    // The tree nests each frame's content under its iframe; refs never repeat across frames.
    expect(indentOf(snapshot, 'textbox "Card number"')).toBeGreaterThan(
      indentOf(snapshot, 'iframe "Checkout frame"'),
    );
    expect(indentOf(snapshot, 'button "Verify identity"')).toBeGreaterThan(
      indentOf(snapshot, 'iframe "Verify frame"'),
    );
    const refs = snapshot.match(/ref=@e\d+/g) ?? [];
    expect(new Set(refs).size, `Refs repeat:\n${snapshot}`).toBe(refs.length);

    const hostButton = findRef(snapshot, "button", "Host button");
    const card = findRef(snapshot, "textbox", "Card number");
    const country = findRef(snapshot, "combobox", "Country");
    const pay = findRef(snapshot, "button", "Pay now");
    const verify = findRef(snapshot, "button", "Verify identity");
    const offer = findRef(snapshot, "button", "Review offer 42");
    const note = findRef(snapshot, "textbox", "Same site note");
    const receipt = findRef(snapshot, "textbox", "Receipt file");
    const sameSiteFile = findRef(snapshot, "textbox", "Same site file");

    await call("browser_fill", { browserId, ref: card, value: "4242" });
    await call("browser_select", { browserId, ref: country, value: "KR" });
    const clicked = await call("browser_click", { browserId, ref: pay });
    expect(
      await evaluateRef(
        call,
        browserId,
        pay,
        "(element) => element.ownerDocument.getElementById('status').textContent",
      ),
    ).toBe("Paid 4242 from KR");
    // The point CDP received must be inside the iframe's content box in main-frame coordinates.
    const payBox = await evaluateRef(
      call,
      browserId,
      pay,
      "(element) => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }",
    );
    const frameBox = JSON.parse(
      (
        await call("browser_evaluate", {
          browserId,
          function:
            "() => { const frame = document.querySelector('iframe[title=\"Checkout frame\"]'); const r = frame.getBoundingClientRect(); return { x: r.x + frame.clientLeft + 11, y: r.y + frame.clientTop + 11 }; }",
        })
      ).resultJson,
    );
    expect(Math.abs(clicked.x - (frameBox.x + payBox.x + payBox.width / 2))).toBeLessThan(1);
    expect(Math.abs(clicked.y - (frameBox.y + payBox.y + payBox.height / 2))).toBeLessThan(1);

    // Each button writes to a sibling: a ref goes stale when its accessible name changes.
    const resultNear = (ref) =>
      evaluateRef(
        call,
        browserId,
        ref,
        "(element) => element.ownerDocument.getElementById('result').textContent",
      );
    await call("browser_click", { browserId, ref: verify });
    expect(await resultNear(verify)).toBe("Verified");
    await call("browser_click", { browserId, ref: offer });
    expect(await resultNear(offer)).toBe("Offer 42 accepted");
    await call("browser_click", { browserId, ref: hostButton });
    expect(await resultNear(hostButton)).toBe("Host clicked");

    await call("browser_fill", { browserId, ref: note, value: "same-site value" });
    expect(await evaluateRef(call, browserId, note, "(element) => element.value")).toBe(
      "same-site value",
    );
    await call("browser_type", { browserId, ref: note, text: " typed" });
    expect(await evaluateRef(call, browserId, note, "(element) => element.value")).toBe(
      "same-site value typed",
    );
    // Keyboard input into an out-of-process frame goes to that frame's own target.
    await call("browser_type", { browserId, ref: card, text: "-typed" });
    await call("browser_keypress", { browserId, ref: card, key: "Enter" });
    expect(await evaluateRef(call, browserId, card, "(element) => element.value")).toBe(
      "4242-typed[enter]",
    );

    await call("browser_upload", { browserId, ref: receipt, filePaths: [uploadName] });
    expect(
      await evaluateRef(call, browserId, receipt, "async (element) => element.files[0]?.text()"),
    ).toBe("uploaded into a frame");
    await call("browser_upload", { browserId, ref: sameSiteFile, filePaths: [uploadName] });
    expect(
      await evaluateRef(call, browserId, sameSiteFile, "(element) => element.files[0]?.name"),
    ).toBe(uploadName);

    // A ref inside the frame wheels the frame's document; a wheel over the frame without a ref too.
    const frameScrollY = (ref) =>
      evaluateRef(call, browserId, ref, "(element) => element.ownerDocument.defaultView.scrollY");
    await evaluateRef(
      call,
      browserId,
      pay,
      "(element) => { element.ownerDocument.defaultView.scrollTo(0, 0); return true; }",
    );
    await call("browser_scroll", { browserId, ref: pay, deltaX: 0, deltaY: 240 });
    await expect.poll(() => frameScrollY(pay)).toBeGreaterThan(0);
    const afterRefScroll = await frameScrollY(pay);
    await call("browser_evaluate", {
      browserId,
      function:
        "() => { const frame = document.querySelector('iframe[title=\"Checkout frame\"]'); frame.style.position = 'fixed'; frame.style.left = '0'; frame.style.top = '0'; frame.style.width = '100vw'; frame.style.height = '100vh'; frame.style.margin = '0'; return true; }",
    });
    await call("browser_scroll", { browserId, deltaX: 0, deltaY: 240 });
    await expect.poll(() => frameScrollY(pay)).toBeGreaterThan(afterRefScroll);

    // Navigating the frame retires its refs; a new snapshot reaches the new document.
    await call("browser_evaluate", {
      browserId,
      function: `() => { document.querySelector('iframe[title="Checkout frame"]').src = 'http://localhost:${servers.framePort}/checkout?reloaded=1'; return true; }`,
    });
    await expect
      .poll(
        async () => {
          const response = await client.callTool({
            name: "browser_click",
            args: { browserId, ref: pay },
          });
          return response.structuredContent?.error?.code ?? "clicked";
        },
        { timeout: 30_000 },
      )
      .toBe("browser_stale_ref");
    const reloaded = await snapshotWithFrames(call, browserId);
    const reloadedCard = findRef(reloaded, "textbox", "Card number");
    await call("browser_fill", { browserId, ref: reloadedCard, value: "fresh" });
    expect(
      await evaluateRef(
        call,
        browserId,
        reloadedCard,
        "(element) => [element.value, element.ownerDocument.title]",
      ),
    ).toEqual(["fresh", "Checkout (reloaded)"]);
    // The navigated frame attached under a new CDP session; pointer input must find it.
    const reloadedPay = findRef(reloaded, "button", "Pay now");
    await call("browser_hover", { browserId, ref: reloadedPay });
    await call("browser_click", { browserId, ref: reloadedPay });
    expect(
      await evaluateRef(
        call,
        browserId,
        reloadedPay,
        "(element) => element.ownerDocument.getElementById('status').textContent",
      ),
    ).toBe("Paid fresh from US");

    const regressions = await runReviewRegressions({ call, client, servers, evaluateMain });

    return {
      frames: processes.map(({ url, processId, parentProcessId }) => ({
        url,
        outOfProcess: parentProcessId !== null && processId !== parentProcessId,
      })),
      snapshotRefs: refs.length,
      clickPoint: { x: clicked.x, y: clicked.y },
      regressions,
    };
  } finally {
    if (browserId) await call("browser_close_tab", { browserId });
    fs.rmSync(path.join(workspaceDir, uploadName), { force: true });
    await servers.close();
  }
}

async function errorCodeOf(client, name, args) {
  const response = await client.callTool({ name, args });
  return response.structuredContent?.error?.code ?? "ok";
}

async function snapshotContaining(call, browserId, texts) {
  let snapshot = "";
  await expect
    .poll(
      async () => {
        snapshot = (await call("browser_snapshot", { browserId })).snapshot;
        return texts.filter((text) => !snapshot.includes(text));
      },
      { timeout: 15_000 },
    )
    .toEqual([]);
  return snapshot;
}

// The cases the review of #5656 reproduced in Electron, one frame each.
// Runs a script in the main world of the guest frame whose URL contains `urlPart`.
function evaluateInGuestFrame(evaluateMain, guestUrl, urlPart, script) {
  return evaluateMain(`
    const { webContents } = process.mainModule.require('electron');
    const guest = webContents.getAllWebContents().find((contents) => contents.getURL() === ${JSON.stringify(guestUrl)});
    const frame = guest.mainFrame.framesInSubtree.find((candidate) => candidate.url.includes(${JSON.stringify(urlPart)}));
    return frame.executeJavaScript(${JSON.stringify(script)});
  `);
}

async function runReviewRegressions({ call, client, servers, evaluateMain }) {
  const report = {};
  let browserId = null;
  try {
    ({ browserId } = await call("browser_new_tab", { url: servers.regressionsUrl }));
    await call("browser_wait", { browserId, text: "Regressions", timeoutMs: 15_000 });
    await snapshotContaining(call, browserId, [
      "Alpha button",
      "Beta button",
      "Left side",
      "Key log input",
      "Search suggestions",
      "Drop target",
      "Hidden pay",
      "Second",
      "Capture target",
      "Closed capture target",
      "Padded content",
    ]);
    // Two snapshots at once: the refs of the first stay valid for the commands that follow.
    let [{ snapshot }] = await Promise.all([
      call("browser_snapshot", { browserId }),
      call("browser_snapshot", { browserId }),
    ]);
    // Refs come from the latest snapshot taken in this tab: a new one numbers them again.
    const ref = (role, name) => findRef(snapshot, role, name);
    const evaluate = (target, fn) => evaluateRef(call, browserId, target, fn);
    const outputNear = (target, id) =>
      evaluate(target, `(element) => element.ownerDocument.getElementById('${id}').textContent`);
    const evaluateHost = async (fn) =>
      JSON.parse((await call("browser_evaluate", { browserId, function: fn })).resultJson);

    // Keys carry their code and key code into an out-of-process frame, and keys without a ref
    // follow focus into it.
    const keyInput = ref("textbox", "Key log input");
    await call("browser_keypress", { browserId, ref: keyInput, key: "/" });
    await call("browser_click", { browserId, ref: keyInput });
    await call("browser_keypress", { browserId, key: "Z" });
    await call("browser_type", { browserId, text: "abc" });
    expect(await outputNear(keyInput, "log")).toBe("/:Slash:191 Z:KeyZ:90 ");
    expect(await evaluate(keyInput, "(element) => element.value")).toBe("/Zabc");
    report.keys = await outputNear(keyInput, "log");

    // A focused out-of-process frame keeps focus across later commands.
    const search = ref("textbox", "Search suggestions");
    await call("browser_click", { browserId, ref: search });
    await call("browser_hover", { browserId, ref: ref("button", "Alpha button") });
    await call("browser_snapshot", { browserId });
    report.focus = await evaluate(
      search,
      "(element) => { const doc = element.ownerDocument; return { hasFocus: doc.hasFocus(), focused: doc.activeElement === element, popupHidden: doc.getElementById('popup').hidden, blurs: doc.getElementById('blurs').value }; }",
    );
    expect(report.focus).toEqual({ hasFocus: true, focused: true, popupHidden: false, blurs: "0" });
    // After the debugger detaches, the next command attaches again and focus is still emulated on
    // the page as well as in the frame.
    await evaluateMain(`
      const { webContents } = process.mainModule.require('electron');
      webContents.getAllWebContents().find((contents) => contents.getURL() === ${JSON.stringify(servers.regressionsUrl)}).debugger.detach();
    `);
    await call("browser_snapshot", { browserId });
    expect(await evaluateHost("() => document.hasFocus()")).toBe(true);
    expect(await evaluate(search, "(element) => element.ownerDocument.hasFocus()")).toBe(true);

    // Keys without a ref reach an out-of-process frame inside an open shadow root.
    await evaluateHost(
      "() => { document.getElementById('shadow-host').shadowRoot.querySelector('iframe').focus(); return true; }",
    );
    await evaluateInGuestFrame(
      evaluateMain,
      servers.regressionsUrl,
      "/shadow",
      "document.querySelector('input').focus(); true",
    );
    await call("browser_type", { browserId, text: "shadow" });
    expect(
      await evaluateInGuestFrame(
        evaluateMain,
        servers.regressionsUrl,
        "/shadow",
        "document.querySelector('input').value",
      ),
    ).toBe("shadow");

    // ...and into one inside a closed shadow root, which only the frame's own focus reveals.
    await evaluateHost("() => { window.closedRoot.querySelector('iframe').focus(); return true; }");
    await evaluateInGuestFrame(
      evaluateMain,
      servers.regressionsUrl,
      "/closed",
      "document.querySelector('input').focus(); true",
    );
    await call("browser_type", { browserId, text: "closed" });
    expect(
      await evaluateInGuestFrame(
        evaluateMain,
        servers.regressionsUrl,
        "/closed",
        "document.querySelector('input').value",
      ),
    ).toBe("closed");

    // A zoomed same-process frame takes input at the zoomed position.
    const second = ref("button", "Second");
    await call("browser_click", { browserId, ref: second });
    expect(await outputNear(second, "result")).toBe("Second clicked");

    // A mirrored same-process frame takes input at the point the user sees the element at.
    const left = ref("button", "Left side");
    const mirroredClick = await call("browser_click", { browserId, ref: left });
    expect(await outputNear(left, "result")).toBe("Left clicked");
    const mirrorBox = await evaluateHost(
      "() => { const r = document.querySelector('iframe[title=\"Mirrored frame\"]').getBoundingClientRect(); return { left: r.left, right: r.right }; }",
    );
    // Mirrored, the left button is drawn at the frame's right edge.
    expect(mirroredClick.x).toBeGreaterThan((mirrorBox.left + mirrorBox.right) / 2);
    report.mirroredClickX = mirroredClick.x;

    // A drop target that scrolls into view does not move the point the source was pressed at.
    const source = ref("button", "Drag source");
    await call("browser_drag", {
      browserId,
      sourceRef: source,
      targetRef: ref("button", "Drop target"),
    });
    expect(await outputNear(source, "log")).toBe("dropped");
    // A drop target already gone fails the drag before the source is pressed or clicked.
    const dropTarget = ref("button", "Drop target");
    await evaluate(dropTarget, "(element) => { element.remove(); return true; }");
    expect(
      await errorCodeOf(client, "browser_drag", {
        browserId,
        sourceRef: source,
        targetRef: dropTarget,
      }),
    ).toBe("browser_stale_ref");
    expect([await outputNear(source, "log"), await outputNear(source, "clicks")]).toEqual([
      "dropped",
      "0",
    ]);
    // A source that captures the pointer and removes the drop target on pointerdown: the drag
    // fails after the press and is released without clicking the source.
    const captureSource = ref("button", "Capture source");
    expect(
      await errorCodeOf(client, "browser_drag", {
        browserId,
        sourceRef: captureSource,
        targetRef: ref("button", "Capture target"),
      }),
    ).toBe("browser_stale_ref");
    expect(await outputNear(captureSource, "captureClicks")).toBe("0");
    // The same when the capturing element sits in an open or a closed shadow root.
    for (const mode of ["Open", "Closed"]) {
      const shadowSource = ref("button", `${mode} capture source`);
      expect(
        await errorCodeOf(client, "browser_drag", {
          browserId,
          sourceRef: shadowSource,
          targetRef: ref("button", `${mode} capture target`),
        }),
      ).toBe("browser_stale_ref");
      expect(await outputNear(shadowSource, `${mode.toLowerCase()}Clicks`)).toBe("0");
    }

    // Removing one of two sibling frames leaves the other's refs on the other.
    const alpha = ref("button", "Alpha button");
    const beta = ref("button", "Beta button");
    await evaluateHost(
      "() => { document.querySelector('iframe[title=\"Alpha frame\"]').remove(); return true; }",
    );
    await call("browser_click", { browserId, ref: beta });
    expect(await outputNear(beta, "result")).toBe("Beta clicked");
    expect(await errorCodeOf(client, "browser_click", { browserId, ref: alpha })).toBe(
      "browser_stale_ref",
    );
    // A page exception that mentions "detached" stays a page error, not a stale ref.
    const pageError = await errorCodeOf(client, "browser_evaluate", {
      browserId,
      ref: beta,
      function: "() => { throw new Error('The selected record is detached'); }",
    });
    expect(pageError).not.toBe("browser_stale_ref");
    expect(pageError).not.toBe("ok");
    report.pageErrorCode = pageError;

    // The same <iframe> removed and inserted again hosts a new frame, which a new snapshot reaches.
    await evaluateHost(
      "() => { const frame = document.querySelector('iframe[title=\"Beta frame\"]'); const parent = frame.parentNode; const next = frame.nextSibling; frame.remove(); parent.insertBefore(frame, next); return true; }",
    );
    snapshot = await snapshotContaining(call, browserId, ["Beta button"]);
    const reinserted = ref("button", "Beta button");
    await call("browser_click", { browserId, ref: reinserted });
    expect(await outputNear(reinserted, "result")).toBe("Beta clicked");

    // An invisible frame takes no clicks.
    const hidden = ref("button", "Hidden pay");
    await evaluateHost(
      "() => { document.querySelector('iframe[title=\"Hidden frame\"]').style.opacity = '0'; return true; }",
    );
    expect(await errorCodeOf(client, "browser_click", { browserId, ref: hidden })).toBe(
      "browser_timeout",
    );
    expect(await outputNear(hidden, "result")).toBe("");

    // A wheel on a frame's padding scrolls the page that draws it, not the frame.
    const padded = ref("button", "Padded content");
    await evaluateHost(
      "() => { const frame = document.querySelector('iframe[title=\"Padded frame\"]'); Object.assign(frame.style, { position: 'fixed', left: '0', top: '0', width: '100vw', height: '100vh', margin: '0', paddingTop: '60vh', boxSizing: 'border-box', background: 'white', zIndex: '10' }); window.scrollTo(0, 0); return true; }",
    );
    await call("browser_scroll", { browserId, deltaX: 0, deltaY: 240 });
    await expect.poll(() => evaluateHost("() => window.scrollY")).toBeGreaterThan(0);
    expect(await evaluate(padded, "(element) => element.ownerDocument.defaultView.scrollY")).toBe(
      0,
    );
  } finally {
    if (browserId) await call("browser_close_tab", { browserId });
  }

  // A page that navigates on its own while a frame is walked gets a snapshot of the new document,
  // not its new URL with the old document's controls.
  let navigatingId = null;
  try {
    ({ browserId: navigatingId } = await call("browser_new_tab", { url: servers.navigatingUrl }));
    await call("browser_wait", {
      browserId: navigatingId,
      text: "Before navigation",
      timeoutMs: 15_000,
    });
    await expect
      .poll(async () => {
        const loaded = await call("browser_evaluate", {
          browserId: navigatingId,
          function: "() => document.querySelector('iframe')?.dataset.loaded === '1'",
        });
        return JSON.parse(loaded.resultJson);
      })
      .toBe(true);
    const navigated = await call("browser_snapshot", { browserId: navigatingId });
    expect(navigated.url).toMatch(/\/after-navigation$/);
    expect(navigated.snapshot).toContain("After navigation");
    expect(navigated.snapshot).not.toContain("Before navigation");
    const after = findRef(navigated.snapshot, "button", "After navigation");
    await call("browser_click", { browserId: navigatingId, ref: after });
    expect(
      await evaluateRef(
        call,
        navigatingId,
        after,
        "(element) => element.ownerDocument.getElementById('result').textContent",
      ),
    ).toBe("After clicked");
    report.navigatedSnapshot = navigated.url;
  } finally {
    if (navigatingId) await call("browser_close_tab", { browserId: navigatingId });
  }

  // Long names count against a frame's text budget, so a frame cannot flood the snapshot.
  let labelsId = null;
  try {
    ({ browserId: labelsId } = await call("browser_new_tab", { url: servers.labelsUrl }));
    await call("browser_wait", { browserId: labelsId, text: "Labels host", timeoutMs: 15_000 });
    let labels = null;
    await expect
      .poll(
        async () => {
          labels = await call("browser_snapshot", { browserId: labelsId });
          return labels.stats.refCount;
        },
        { timeout: 15_000 },
      )
      .toBeGreaterThan(0);
    expect(labels.truncated).toBe(true);
    expect(labels.stats.refCount).toBeLessThan(60);
    expect(labels.title).toHaveLength(1_000);
    expect(labels.title.length + labels.snapshot.length).toBeLessThanOrEqual(80_000);
    report.longLabels = { refCount: labels.stats.refCount, textLength: labels.stats.textLength };
  } finally {
    if (labelsId) await call("browser_close_tab", { browserId: labelsId });
  }
  return report;
}
