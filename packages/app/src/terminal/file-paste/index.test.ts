import { describe, expect, it } from "vitest";
import { FileUploadTooLargeError, type UploadLimit } from "@/attachments/upload-limit";
import { TerminalFilePasteQueue, type TerminalFile, type TerminalFilePasteTarget } from "./index";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function file(fileName: string, bytes: number[] = [1, 2, 3]): TerminalFile {
  return { fileName, mimeType: "image/png", bytes: new Uint8Array(bytes) };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

class FakeHost implements TerminalFilePasteTarget {
  readonly uploads: TerminalFile[] = [];
  readonly pasted: string[] = [];
  uploadLimit: UploadLimit | null = null;
  private readonly results = new Map<string, Promise<string>>();

  holdUpload(fileName: string): ReturnType<typeof deferred<string>> {
    const result = deferred<string>();
    this.results.set(fileName, result.promise);
    return result;
  }

  async upload(input: TerminalFile): Promise<string> {
    this.uploads.push(input);
    return this.results.get(input.fileName) ?? `/host/uploads/${input.fileName}`;
  }

  paste(text: string): void {
    this.pasted.push(text);
  }
}

function createQueue() {
  const events = { uploading: [] as boolean[], uploaded: 0, failures: [] as unknown[] };
  const queue = new TerminalFilePasteQueue({
    onUploadingChange: (uploading) => {
      events.uploading.push(uploading);
    },
    onUploaded: () => {
      events.uploaded += 1;
    },
    onFailure: (error) => {
      events.failures.push(error);
    },
  });
  return { queue, events, host: new FakeHost() };
}

describe("terminal file paste queue", () => {
  it("pastes each uploaded host path in gesture order", async () => {
    const { queue, host, events } = createQueue();
    const firstRead = deferred<TerminalFile | null>();
    const firstUpload = host.holdUpload("a.png");

    queue.add(firstRead.promise, host);
    queue.add(Promise.resolve(file("b.png")), host);
    await settle();
    expect(host.uploads).toEqual([]);

    firstRead.resolve(file("a.png"));
    await settle();
    expect(host.uploads.map((upload) => upload.fileName)).toEqual(["a.png"]);

    firstUpload.resolve("/host/uploads/a.png");
    await settle();
    expect(host.pasted).toEqual(["'/host/uploads/a.png' ", "'/host/uploads/b.png' "]);
    expect(host.pasted.join("")).toBe("'/host/uploads/a.png' '/host/uploads/b.png' ");
    expect(events).toEqual({ uploading: [true, false, true, false], uploaded: 2, failures: [] });
  });

  it("quotes Windows host paths for the host shell", async () => {
    const { queue, host } = createQueue();
    host.holdUpload("shot.png").resolve("C:\\Users\\Jo Doe\\.paseo\\uploads\\upload_1\\shot.png");

    queue.add(Promise.resolve(file("shot.png")), host);
    await settle();

    expect(host.pasted).toEqual(['"C:\\Users\\Jo Doe\\.paseo\\uploads\\upload_1\\shot.png" ']);
  });

  it("uploads under a file name that needs no shell quoting", async () => {
    const { queue, host } = createQueue();

    queue.add(Promise.resolve(file("Screen Shot #1 (it's $HOME).png")), host);
    await settle();

    expect(host.uploads.map((upload) => upload.fileName)).toEqual([
      "Screen_Shot__1__it_s__HOME_.png",
    ]);
  });

  it("does nothing for a gesture that carried no file", async () => {
    const { queue, host, events } = createQueue();

    queue.add(Promise.resolve(null), host);
    await settle();

    expect(host.uploads).toEqual([]);
    expect(host.pasted).toEqual([]);
    expect(events).toEqual({ uploading: [], uploaded: 0, failures: [] });
  });

  it("reports a failed upload and keeps pasting later files", async () => {
    const { queue, host, events } = createQueue();
    const diskFull = new Error("disk full");
    host.holdUpload("a.png").reject(diskFull);

    queue.add(Promise.resolve(file("a.png")), host);
    queue.add(Promise.resolve(file("b.png")), host);
    await settle();

    expect(events.failures).toEqual([diskFull]);
    expect(events.uploaded).toBe(1);
    expect(host.pasted).toEqual(["'/host/uploads/b.png' "]);
  });

  it("reports unreadable and oversized files without uploading them", async () => {
    const { queue, host, events } = createQueue();
    host.uploadLimit = { reason: "relay", maxBytes: 50 * 1024 * 1024 };
    const oversized = {
      ...file("big.png"),
      bytes: new Uint8Array(50 * 1024 * 1024 + 1),
    };

    const unreadable = new Error("unreadable");
    queue.add(Promise.reject(unreadable), host);
    queue.add(Promise.resolve(oversized), host);
    await settle();

    expect(events.failures).toHaveLength(2);
    expect(events.failures[0]).toBe(unreadable);
    expect(events.failures[1]).toBeInstanceOf(FileUploadTooLargeError);
    expect((events.failures[1] as FileUploadTooLargeError).fileName).toBe("big.png");
    expect((events.failures[1] as FileUploadTooLargeError).message).toBe(
      "big.png is too large. Uploads over the relay are limited to 50MB. " +
        "Use a direct or Tailscale connection for larger files.",
    );
    expect(host.uploads).toEqual([]);
  });

  it("uploads a file over 50 MB when the connection has no upload limit", async () => {
    const { queue, host, events } = createQueue();
    const large = { ...file("big.png"), bytes: new Uint8Array(50 * 1024 * 1024 + 1) };

    queue.add(Promise.resolve(large), host);
    await settle();

    expect(events.failures).toEqual([]);
    expect(host.pasted).toEqual(["'/host/uploads/big.png' "]);
  });

  it("never pastes the path of an upload cancelled mid-flight", async () => {
    const { queue, host, events } = createQueue();
    const upload = host.holdUpload("a.png");

    queue.add(Promise.resolve(file("a.png")), host);
    queue.add(Promise.resolve(file("b.png")), host);
    await settle();
    expect(queue.cancel()).toBe(true);
    expect(events.uploading).toEqual([true, false]);

    upload.resolve("/host/uploads/a.png");
    await settle();
    expect(host.pasted).toEqual([]);
    expect(host.uploads.map((entry) => entry.fileName)).toEqual(["a.png"]);
    expect(events.failures).toEqual([]);
    expect(events.uploaded).toBe(0);
  });

  it("does not hold new pastes behind a cancelled upload that never settles", async () => {
    const { queue, host, events } = createQueue();
    host.holdUpload("stuck.png");

    queue.add(Promise.resolve(file("stuck.png")), host);
    await settle();
    queue.cancel();
    queue.add(Promise.resolve(file("next.png")), host);
    await settle();

    expect(host.pasted).toEqual(["'/host/uploads/next.png' "]);
    expect(events.uploading).toEqual([true, false, true, false]);
    expect(queue.cancel()).toBe(false);
  });
});
