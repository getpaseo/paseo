import { describe, expect, it } from "vitest";
import {
  diffInteractionWindowTop,
  pinnedHeaderTop,
  resolveVisibleFileSections,
} from "./header-layout";
import type { DiffFileSection } from "./types";

describe("diff header viewport", () => {
  it("keeps a many-file document bounded by the viewport", () => {
    const files = Array.from({ length: 2_000 }, (_, index) => collapsedFile(index));

    const window = resolveVisibleFileSections({
      files,
      scrollTop: 30_000,
      viewportHeight: 600,
      overscan: 600,
    });

    expect(window.files.length).toBeLessThanOrEqual(61);
    expect(window.sticky?.fileIndex).toBe(1_000);
  });

  it("pins an expanded file whose original header is outside overscan", () => {
    const files = [expandedFile(0, 4_000), collapsedFile(1, 4_030)];

    const window = resolveVisibleFileSections({
      files,
      scrollTop: 2_000,
      viewportHeight: 600,
      overscan: 600,
    });

    expect(window.files.map((file) => file.path)).toEqual(["file-0.ts"]);
    expect(window.sticky).toBe(files[0]);
  });

  it("keeps pinnedHeaderTop stationary at scrollTop until the next file reaches it", () => {
    const file = expandedFile(0, 100);
    // File spans 0..130 with a 30px header.
    expect(pinnedHeaderTop(file, -20)).toBe(0);
    expect(pinnedHeaderTop(file, 0)).toBe(0);
    expect(pinnedHeaderTop(file, 50)).toBe(50);
    expect(pinnedHeaderTop(file, 115)).toBe(115);
    expect(pinnedHeaderTop(file, 129)).toBe(129);
    expect(pinnedHeaderTop(file, 130)).toBe(130);
    // Clamps at file.bottom so off-screen press targets do not drift past the file.
    expect(pinnedHeaderTop(file, 200)).toBe(130);
  });

  it("keeps the pinned file sticky until the next file swaps in at its boundary", () => {
    const files = [expandedFile(0, 100), collapsedFile(1, 130)];

    expect(
      resolveVisibleFileSections({ files, scrollTop: 129, viewportHeight: 100, overscan: 0 })
        .sticky,
    ).toBe(files[0]);
    expect(
      resolveVisibleFileSections({ files, scrollTop: 130, viewportHeight: 100, overscan: 0 })
        .sticky,
    ).toBe(files[1]);
  });
});

describe("diff interaction window", () => {
  it("retains one shell window across two viewport heights", () => {
    expect(diffInteractionWindowTop(0, 500)).toBe(0);
    expect(diffInteractionWindowTop(999, 500)).toBe(0);
    expect(diffInteractionWindowTop(1_000, 500)).toBe(1_000);
  });
});

function collapsedFile(fileIndex: number, top = fileIndex * 30): DiffFileSection {
  return section(fileIndex, top, top + 30, true);
}

function expandedFile(fileIndex: number, bodyHeight: number): DiffFileSection {
  const top = fileIndex === 0 ? 0 : bodyHeight - 30;
  return section(fileIndex, top, top + 30 + bodyHeight, false);
}

function section(
  fileIndex: number,
  top: number,
  bottom: number,
  isCollapsed: boolean,
): DiffFileSection {
  const path = `file-${fileIndex}.ts`;
  return {
    file: {
      path,
      oldPath: undefined,
      additions: 1,
      deletions: 1,
      isNew: false,
      isDeleted: false,
      hunks: [],
    },
    fileIndex,
    path,
    top,
    headerHeight: 30,
    bodyTop: top + 30,
    bodyHeight: bottom - top - 30,
    bottom,
    gutterWidth: 30,
    contentWidth: 300,
    rowStart: 0,
    rowEnd: 0,
    isCollapsed,
  };
}
