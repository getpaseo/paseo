import { describe, expect, it } from "vitest";
import { describeKinds } from "./kinds";
import type { AttachmentEntry, AttachmentKind } from "./types";

function entry(kind: AttachmentKind): AttachmentEntry {
  return {
    key: Math.random().toString(),
    lead: { type: "icon", icon: null },
    title: "name",
    type: "",
    kind,
    open: null,
    openLabel: "",
    onRemove: null,
    removeLabel: "",
  };
}

const formatImages = (count: number) => (count === 1 ? "1 image" : `${count} images`);

describe("describeKinds", () => {
  it("counts images and file types and names the rest, in order of first appearance", () => {
    const entries = [
      entry({ type: "other", name: "Typed by Sam" }),
      entry({ type: "image" }),
      entry({ type: "file", fileType: "CSV" }),
      entry({ type: "file", fileType: "CSV" }),
      entry({ type: "file", fileType: "MD" }),
      entry({ type: "image" }),
    ];

    expect(describeKinds(entries, formatImages)).toBe("Typed by Sam, 2 images, 2 CSV, 1 MD");
  });
});
