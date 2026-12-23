import { describe, expect, it } from "vitest";
import {
  preserveText,
  finishSecretSave,
  followHostValue,
  openTextDraft,
  typeText,
} from "./text-draft";

describe("text draft", () => {
  it("preserves an explicit draft even when it matches the previous host", () => {
    expect(preserveText(openTextDraft("Work"), "Client")).toEqual({
      hostValue: "Client",
      text: "Work",
      revision: 0,
    });
  });
  it("follows the host while the user has not edited", () => {
    expect(followHostValue(openTextDraft("Work"), "Client")).toEqual({
      hostValue: "Client",
      text: "Client",
      revision: 1,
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
      revision: 0,
    });
  });

  it("empties a saved secret, but not one typed after it was sent", () => {
    const sent = typeText(openTextDraft(""), "sk-one");

    expect(finishSecretSave(sent, "sk-one")).toMatchObject({ text: "", revision: 1 });
    expect(finishSecretSave(typeText(sent, "sk-two"), "sk-one").text).toBe("sk-two");
  });
});
