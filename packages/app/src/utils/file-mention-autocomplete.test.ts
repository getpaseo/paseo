import { describe, expect, it } from "vitest";
import { findActiveFileMention } from "./file-mention-autocomplete";

describe("findActiveFileMention", () => {
  it("detects mentions at the start of input", () => {
    const mention = findActiveFileMention({
      text: "@src/components",
      cursorIndex: "@src/components".length,
    });
    expect(mention).toEqual({
      start: 0,
      end: "@src/components".length,
      query: "src/components",
    });
  });

  it("detects mentions in the middle of input using cursor position", () => {
    const text = "read @src/com before merging";
    const cursorIndex = text.indexOf(" before");
    const mention = findActiveFileMention({
      text,
      cursorIndex,
    });
    expect(mention).toEqual({
      start: text.indexOf("@"),
      end: cursorIndex,
      query: "src/com",
    });
  });

  it("returns null when cursor is outside the mention token", () => {
    const text = "please review @src/components now";
    const mention = findActiveFileMention({
      text,
      cursorIndex: text.length,
    });
    expect(mention).toBeNull();
  });

  it("detects mentions right after punctuation", () => {
    for (const text of ["See (@read", 'quote "@read', "list,@read"]) {
      expect(findActiveFileMention({ text, cursorIndex: text.length })).toEqual({
        start: text.length - "@read".length,
        end: text.length,
        query: "read",
      });
    }
  });

  it("returns null when @ at start is followed by a delimiter", () => {
    const mention = findActiveFileMention({
      text: "@ ",
      cursorIndex: 2,
    });
    expect(mention).toBeNull();
  });

  it("returns null for the issue #1364 angle-bracket email example", () => {
    const text = "user <12345+user@noreply.example.com>";
    const mention = findActiveFileMention({
      text,
      cursorIndex: text.length,
    });
    expect(mention).toBeNull();
  });

  it("returns null for email addresses (word char before @)", () => {
    const text = "alice@example.com";
    const mention = findActiveFileMention({
      text,
      cursorIndex: text.length,
    });
    expect(mention).toBeNull();
  });

  it("returns null for email addresses (+ immediately before @)", () => {
    // Local part ends with + so the character at index-1 is '+', not a word char.
    const text = "noreply+@example.com";
    const mention = findActiveFileMention({
      text,
      cursorIndex: text.length,
    });
    expect(mention).toBeNull();
  });

  it("returns null for plus-tagged email local parts", () => {
    const text = "noreply+tag@example.com";
    const mention = findActiveFileMention({
      text,
      cursorIndex: text.length,
    });
    expect(mention).toBeNull();
  });

  it("returns null when query contains angle brackets", () => {
    const text = "check @foo<bar> end";
    const mention = findActiveFileMention({
      text,
      cursorIndex: text.indexOf(" end"),
    });
    expect(mention).toBeNull();
  });

  it("returns null when query ends with a closing angle bracket", () => {
    const text = "check @foo>";
    const mention = findActiveFileMention({
      text,
      cursorIndex: text.length,
    });
    expect(mention).toBeNull();
  });

  it("still detects a file mention after an email in the same input", () => {
    const text = "user <12345+user@noreply.example.com> and also @file";
    const mention = findActiveFileMention({
      text,
      cursorIndex: text.length,
    });
    expect(mention).toEqual({
      start: text.lastIndexOf("@"),
      end: text.length,
      query: "file",
    });
  });
});
