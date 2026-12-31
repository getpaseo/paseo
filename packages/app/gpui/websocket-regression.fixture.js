import { AppRegistry } from "react-native";

AppRegistry.registerComponent("Paseo", () => () => null);

// The native test supplies a loopback server before loading this bundle.
const base = globalThis.__webSocketRegressionUrl;
async function connect(path, expectedCode, localClose = false) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${base}/${path}`);
    const timeout = setTimeout(() => reject(new Error(`${path}: timed out`)), 5000);
    let echoed = false;
    socket.addEventListener("open", () => socket.send("native websocket regression"));
    socket.addEventListener("message", (event) => {
      echoed = event.data === "native websocket regression";
      if (localClose) socket.close(1000, "client done");
    });
    socket.addEventListener("close", (event) => {
      clearTimeout(timeout);
      if (event.code !== expectedCode || (expectedCode === 1000 && !echoed)) {
        reject(new Error(`${path}: code=${event.code}, echoed=${echoed}`));
      } else {
        resolve();
      }
    });
  });
}

function assertArrayBufferEquals(label, actual, expected) {
  if (!(actual instanceof ArrayBuffer)) {
    throw new Error(
      `${label}: expected ArrayBuffer, got ${Object.prototype.toString.call(actual)}`,
    );
  }
  const actualBytes = new Uint8Array(actual);
  if (actualBytes.byteLength !== expected.byteLength) {
    throw new Error(
      `${label}: byteLength mismatch (got ${actualBytes.byteLength}, expected ${expected.byteLength})`,
    );
  }
  for (let i = 0; i < expected.byteLength; i++) {
    if (actualBytes[i] !== expected[i]) {
      throw new Error(
        `${label}: byte mismatch at ${i} (got ${actualBytes[i]}, expected ${expected[i]})`,
      );
    }
  }
}

async function waitForClose(socket) {
  let timeout;
  try {
    await Promise.race([
      new Promise((resolve) => socket.addEventListener("close", () => resolve())),
      new Promise((resolve) => {
        timeout = setTimeout(resolve, 5000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function withEchoSocket(fn) {
  const socket = new WebSocket(`${base}/echo`);
  socket.binaryType = "arraybuffer";
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("echo: open timed out")), 5000);
    socket.addEventListener("open", () => {
      clearTimeout(timeout);
      resolve();
    });
    socket.addEventListener("close", (event) => {
      clearTimeout(timeout);
      reject(new Error(`echo: closed before open (code=${event.code}, reason=${event.reason})`));
    });
  });

  const roundTrip = (payload, label, timeoutMs = 30_000) =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`${label}: timed out`)), timeoutMs);
      const onMessage = (event) => {
        clearTimeout(timeout);
        socket.removeEventListener("message", onMessage);
        socket.removeEventListener("close", onClose);
        resolve(event.data);
      };
      const onClose = (event) => {
        clearTimeout(timeout);
        socket.removeEventListener("message", onMessage);
        socket.removeEventListener("close", onClose);
        reject(new Error(`${label}: closed code=${event.code} reason=${event.reason}`));
      };
      socket.addEventListener("message", onMessage);
      socket.addEventListener("close", onClose);
      socket.send(payload);
    });

  try {
    await fn(roundTrip);
  } finally {
    if (socket.readyState !== WebSocket.CLOSED) {
      socket.close(1000, "echo done");
      await waitForClose(socket);
    }
  }
}

async function run() {
  // Keep retrying through the real RN WebSocket API. Before the fix, native
  // clients survived terminal events and exhausted the Mac's descriptor limit.
  for (const [path, code, localClose] of [
    ["reject", 1006, false],
    ["remote-close", 1000, false],
    ["local-close", 1000, true],
  ]) {
    for (let attempt = 0; attempt < 128; attempt++) {
      await connect(path, code, localClose);
    }
    console.log(`WEBSOCKET_REGRESSION_PASS ${path}`);
  }

  // Verify direct jsi::ArrayBuffer delivery across 0-byte, small, and all 0x00..0xFF bytes.
  await withEchoSocket(async (roundTrip) => {
    const empty = new Uint8Array(0);
    for (let i = 0; i < 64; i++) {
      const echoed = await roundTrip(new ArrayBuffer(0), `empty-binary-${i}`);
      assertArrayBufferEquals(`empty-binary-${i}`, echoed, empty);
    }
    const small = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    assertArrayBufferEquals("small-binary", await roundTrip(small.buffer, "small-binary"), small);
    const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    assertArrayBufferEquals(
      "all-bytes-binary",
      await roundTrip(allBytes.buffer, "all-bytes-binary"),
      allBytes,
    );
    console.log("WEBSOCKET_REGRESSION_PASS binary-arraybuffer-parity");

    // Verify >16 MiB (17 MiB = 17,825,792 B) text frame round-trips without 1006.
    const seventeenMiB = 17 * 1024 * 1024;
    const textChunk = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_".repeat(16);
    const largeText = textChunk.repeat(seventeenMiB / textChunk.length);
    const echoedText = await roundTrip(largeText, "large-text-17mib");
    if (typeof echoedText !== "string" || echoedText !== largeText) {
      throw new Error(
        `large-text-17mib: mismatch (type=${typeof echoedText}, length=${echoedText?.length})`,
      );
    }
    console.log("WEBSOCKET_REGRESSION_PASS large-text-17mib");

    // Verify >16 MiB (17 MiB = 17,825,792 B) binary frame round-trips byte-for-byte.
    const largeBinary = new Uint8Array(seventeenMiB);
    for (let i = 0; i < seventeenMiB; i++) {
      largeBinary[i] = (i * 31 + 17) & 0xff;
    }
    const echoedBinary = await roundTrip(largeBinary.buffer, "large-binary-17mib");
    assertArrayBufferEquals("large-binary-17mib", echoedBinary, largeBinary);
    console.log("WEBSOCKET_REGRESSION_PASS large-binary-17mib");
  });

  console.log("WEBSOCKET_REGRESSION_COMPLETE");
}
setTimeout(() => {
  run().catch((error) => console.error(`WEBSOCKET_REGRESSION_FAIL ${error.message}`));
}, 0);
