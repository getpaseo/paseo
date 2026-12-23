import { describe, expect, it } from "vitest";
import { finishSecretSave, followHostValue, openTextDraft, typeText } from "./text-draft";

describe("text draft", () => {
  it("follows remote changes after undo at rest", () => {
    const undone = typeText(typeText(openTextDraft("/old"), "/temp"), "/old");
    expect(followHostValue(undone, "/remote").text).toBe("/remote");
  });
  it("keeps the previous path retyped during save", () => {
    expect(
      followHostValue(typeText(typeText(openTextDraft("/old"), "/new"), "/old", true), "/new").text,
    ).toBe("/old");
  });
  it("follows the host while the user has not edited", () => {
    expect(followHostValue(openTextDraft("Work"), "Client")).toEqual({
      hostValue: "Client",
      text: "Client",
      edited: false,
      filledFrom: "Client",
      emptied: 0,
    });
  });

  it("takes the saved value as the host holds it", () => {
    const typed = typeText(openTextDraft("Work"), " Client ");

    expect(followHostValue(typed, "Client").text).toBe("Client");
  });

  it("keeps an edit made while the host's value changes, such as during a save", () => {
    const typed = typeText(openTextDraft("Work"), "Client B");

    expect(followHostValue(typed, "Client")).toEqual({
      hostValue: "Client",
      text: "Client B",
      edited: true,
      filledFrom: "Work",
      emptied: 0,
    });
  });

  it("empties a saved secret, but not one typed after it was sent", () => {
    const sent = typeText(openTextDraft(""), "sk-one");

    expect(finishSecretSave(sent, "sk-one")).toMatchObject({ text: "", emptied: 1 });
    expect(finishSecretSave(typeText(sent, "sk-two"), "sk-one").text).toBe("sk-two");
  });
});
