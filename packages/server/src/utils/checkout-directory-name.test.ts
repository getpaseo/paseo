import { describe, expect, it } from "vitest";
import { isValidCheckoutDirectoryName } from "./checkout-directory-name.js";

describe("checkout directory names", () => {
  it("accepts names other forges produce, including characters GitHub forbids", () => {
    expect(isValidCheckoutDirectoryName("my-app", "linux")).toBe(true);
    expect(isValidCheckoutDirectoryName("weird+name", "linux")).toBe(true);
    expect(isValidCheckoutDirectoryName("group.sub", "linux")).toBe(true);
    expect(isValidCheckoutDirectoryName("~user-project", "linux")).toBe(true);
    expect(isValidCheckoutDirectoryName("héllo-世界", "linux")).toBe(true);
  });

  it("rejects strings that cannot name a directory", () => {
    expect(isValidCheckoutDirectoryName("", "linux")).toBe(false);
    expect(isValidCheckoutDirectoryName(".", "linux")).toBe(false);
    expect(isValidCheckoutDirectoryName("..", "linux")).toBe(false);
    expect(isValidCheckoutDirectoryName("team/name", "linux")).toBe(false);
    expect(isValidCheckoutDirectoryName("team\\name", "linux")).toBe(false);
    expect(isValidCheckoutDirectoryName("nul\u0000name", "linux")).toBe(false);
  });

  it("applies Windows naming rules on a Windows host", () => {
    expect(isValidCheckoutDirectoryName("my-app", "win32")).toBe(true);
    expect(isValidCheckoutDirectoryName("weird+name", "win32")).toBe(true);
    expect(isValidCheckoutDirectoryName("héllo", "win32")).toBe(true);
    expect(isValidCheckoutDirectoryName("my-app.", "win32")).toBe(false);
    expect(isValidCheckoutDirectoryName("my-app ", "win32")).toBe(false);
    expect(isValidCheckoutDirectoryName("CON", "win32")).toBe(false);
    expect(isValidCheckoutDirectoryName("con.txt", "win32")).toBe(false);
    expect(isValidCheckoutDirectoryName("COM1", "win32")).toBe(false);
    expect(isValidCheckoutDirectoryName("file:name", "win32")).toBe(false);
    expect(isValidCheckoutDirectoryName("a*b", "win32")).toBe(false);
  });
});
