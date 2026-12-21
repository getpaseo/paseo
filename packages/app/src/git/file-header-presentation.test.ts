import { describe, expect, it } from "vitest";
import { allocateDiffHeaderTextWidths, diffFileChangeKind } from "./file-header-presentation";

describe("diff file header text allocation", () => {
  it("gives the filename its full width before truncating the directory", () => {
    expect(
      allocateDiffHeaderTextWidths({ available: 120, nameWidth: 80, directoryWidth: 100 }),
    ).toEqual({ name: 80, directory: 36 });
  });

  it("uses all available width for a filename that cannot fit", () => {
    expect(
      allocateDiffHeaderTextWidths({ available: 60, nameWidth: 80, directoryWidth: 100 }),
    ).toEqual({ name: 60, directory: 0 });
  });

  it("does not truncate a fitting filename merely to reserve the gap", () => {
    expect(
      allocateDiffHeaderTextWidths({ available: 82, nameWidth: 80, directoryWidth: 100 }),
    ).toEqual({ name: 80, directory: 0 });
  });
});

describe("diff file change kind", () => {
  it("reports a file with an old path as renamed", () => {
    expect(diffFileChangeKind({ isNew: false, isDeleted: false, oldPath: "src/a.txt" })).toBe(
      "renamed",
    );
  });

  it("keeps added, deleted, and modified files as before", () => {
    expect(diffFileChangeKind({ isNew: true, isDeleted: false })).toBe("added");
    expect(diffFileChangeKind({ isNew: false, isDeleted: true })).toBe("deleted");
    expect(diffFileChangeKind({ isNew: false, isDeleted: false })).toBe("modified");
  });
});
