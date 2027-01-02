import { describe, expect, it } from "vitest";
import { canManageAccess, canManageDaemon } from "./can-manage-access";

describe("canManageAccess", () => {
  it("denies access before handshake when serverInfo is missing", () => {
    expect(canManageAccess(null)).toBe(false);
    expect(canManageAccess(undefined)).toBe(false);
  });

  it("allows connected legacy daemons that omit permissions", () => {
    expect(canManageAccess({ permissions: undefined })).toBe(true);
    expect(canManageAccess({})).toBe(true);
  });

  it("checks access.manage when permissions are present", () => {
    expect(canManageAccess({ permissions: ["daemon.read", "daemon.manage"] })).toBe(false);
    expect(canManageAccess({ permissions: ["daemon.read", "access.manage"] })).toBe(true);
  });
});

describe("canManageDaemon", () => {
  it("denies daemon management before handshake when serverInfo is missing", () => {
    expect(canManageDaemon(null)).toBe(false);
    expect(canManageDaemon(undefined)).toBe(false);
  });

  it("allows connected legacy daemons that omit permissions", () => {
    expect(canManageDaemon({ permissions: undefined })).toBe(true);
    expect(canManageDaemon({})).toBe(true);
  });

  it("checks daemon.manage when permissions are present", () => {
    expect(canManageDaemon({ permissions: ["daemon.read", "workspace.write"] })).toBe(false);
    expect(canManageDaemon({ permissions: ["daemon.read", "daemon.manage"] })).toBe(true);
  });
});
