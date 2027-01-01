import { afterEach, describe, expect, it } from "vitest";
import type { ToastApi } from "@/components/toast-host";
import { setAppToastApi } from "@/contexts/app-toast";
import { createPluginNotifier } from "./notify";

describe("plugin notifier", () => {
  afterEach(() => setAppToastApi(null));

  it("routes toast levels, drops blank messages, and stays silent before app mount", () => {
    const notify = createPluginNotifier();
    expect(() => notify.success("Captured")).not.toThrow();

    const shown: Array<{ content: unknown; variant: string | undefined }> = [];
    const errors: string[] = [];
    const api: ToastApi = {
      show: (content, opts) => (shown.push({ content, variant: opts?.variant }), () => {}),
      copied: () => undefined,
      error: (msg) => errors.push(msg),
    };
    setAppToastApi(api);
    notify.success("Captured");
    notify.info("Working");
    notify.error("Capture failed");
    notify.success("   ");
    notify.error("");

    expect(shown).toEqual([
      { content: "Captured", variant: "success" },
      { content: "Working", variant: "info" },
    ]);
    expect(errors).toEqual(["Capture failed"]);
  });
});
