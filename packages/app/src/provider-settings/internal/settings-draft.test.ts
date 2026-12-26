import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";
import { describe, expect, it } from "vitest";
import {
  EMPTY_SETTINGS_DRAFT,
  clearDraftSecretOverride,
  clearSecretsFromDraft,
  clearValuesFromDraft,
  evaluateSettingsDraft,
  markDraftSecretClear,
  setDraftSecretText,
  setDraftValue,
} from "./settings-draft";

const FIELDS: ProviderConfigField[] = [
  { type: "directory", key: "configDir", label: "Config folder" },
  {
    type: "toggle",
    key: "shareStaticConfig",
    label: "Share instructions and skills",
    default: false,
    visibleWhen: { key: "configDir", equals: { mode: "managed" } },
  },
  {
    type: "select",
    key: "credentialSource",
    label: "Credential source",
    default: "cli_login",
    options: [
      { value: "cli_login", label: "CLI login" },
      { value: "api_key", label: "API key" },
    ],
  },
  {
    type: "secret",
    key: "apiKey",
    label: "API key",
    required: true,
    visibleWhen: { key: "credentialSource", equals: "api_key" },
  },
  { type: "text", key: "baseUrl", label: "Base URL" },
];

describe("settings draft model", () => {
  it("stays clean until a visible field differs from saved host values", () => {
    const clean = evaluateSettingsDraft({
      fields: FIELDS,
      savedValues: {},
      secretStatus: { apiKey: false },
      draft: EMPTY_SETTINGS_DRAFT,
    });
    expect(clean.isDirty).toBe(false);
    expect(clean.canSave).toBe(false);
    expect(clean.savePlan.secretUpdates).toBeNull();
    expect(clean.savePlan.configUpdates).toBeNull();

    // Toggle to managed and back to default -> clean again.
    let draft = setDraftValue(EMPTY_SETTINGS_DRAFT, "configDir", { mode: "managed" });
    expect(
      evaluateSettingsDraft({
        fields: FIELDS,
        savedValues: {},
        secretStatus: { apiKey: false },
        draft,
      }).isDirty,
    ).toBe(true);

    draft = setDraftValue(draft, "configDir", { mode: "default" });
    expect(
      evaluateSettingsDraft({
        fields: FIELDS,
        savedValues: {},
        secretStatus: { apiKey: false },
        draft,
      }).isDirty,
    ).toBe(false);
  });

  it("reveals conditional fields from draft edits and plans secret + config updates together", () => {
    let draft = setDraftValue(EMPTY_SETTINGS_DRAFT, "credentialSource", "api_key");
    draft = setDraftSecretText(draft, "apiKey", "  sk-test  ");
    draft = setDraftValue(draft, "baseUrl", " https://api.example.test ");

    const state = evaluateSettingsDraft({
      fields: FIELDS,
      savedValues: { credentialSource: "cli_login" },
      secretStatus: { apiKey: false },
      draft,
    });

    expect(state.shownFields.map((f) => f.key)).toContain("apiKey");
    expect(state.isDirty).toBe(true);
    expect(state.canSave).toBe(true);
    expect(state.savePlan.secretUpdates).toEqual({ apiKey: "sk-test" });
    expect(state.savePlan.configUpdates).toEqual({
      credentialSource: "api_key",
      baseUrl: "https://api.example.test",
    });
  });

  it("distinguishes unchanged, replace, and clear for secrets", () => {
    // Clearing a stored secret is dirty and plans null.
    const clearing = markDraftSecretClear(EMPTY_SETTINGS_DRAFT, "apiKey");
    const clearState = evaluateSettingsDraft({
      fields: FIELDS,
      savedValues: { credentialSource: "api_key" },
      secretStatus: { apiKey: true },
      draft: clearing,
    });
    expect(clearState.isDirty).toBe(true);
    expect(clearState.savePlan.secretUpdates).toEqual({ apiKey: null });

    // Undoing clear returns to clean.
    const undone = clearDraftSecretOverride(clearing, "apiKey");
    expect(
      evaluateSettingsDraft({
        fields: FIELDS,
        savedValues: { credentialSource: "api_key" },
        secretStatus: { apiKey: true },
        draft: undone,
      }).isDirty,
    ).toBe(false);

    // Clearing an unstored secret is a no-op.
    expect(
      evaluateSettingsDraft({
        fields: FIELDS,
        savedValues: { credentialSource: "api_key" },
        secretStatus: { apiKey: false },
        draft: clearing,
      }).isDirty,
    ).toBe(false);
  });

  it("disables Save while keeping dirty state when Custom folder path is empty", () => {
    const draft = setDraftValue(EMPTY_SETTINGS_DRAFT, "configDir", { mode: "custom", text: "   " });
    const state = evaluateSettingsDraft({
      fields: FIELDS,
      savedValues: {},
      secretStatus: {},
      draft,
    });
    expect(state.isDirty).toBe(true);
    expect(state.canSave).toBe(false);
    expect(state.invalidKeys).toEqual(["configDir"]);
    expect(state.savePlan.configUpdates).toBeNull();
  });

  it("ignores hidden secret edits when credential source switches back to CLI login", () => {
    let draft = setDraftValue(EMPTY_SETTINGS_DRAFT, "credentialSource", "api_key");
    draft = setDraftSecretText(draft, "apiKey", "sk-hidden");
    draft = setDraftValue(draft, "credentialSource", "cli_login");

    const state = evaluateSettingsDraft({
      fields: FIELDS,
      savedValues: { credentialSource: "cli_login" },
      secretStatus: { apiKey: false },
      draft,
    });
    expect(state.isDirty).toBe(false);
    expect(state.savePlan.secretUpdates).toBeNull();
  });

  it("clears only submitted entries that were not edited again while saving", () => {
    let draft = setDraftSecretText(EMPTY_SETTINGS_DRAFT, "apiKey", "sk-one");
    draft = setDraftValue(draft, "baseUrl", "https://one.test");
    const submitted = evaluateSettingsDraft({
      fields: FIELDS,
      savedValues: { credentialSource: "api_key" },
      secretStatus: { apiKey: false },
      draft,
    }).savePlan;

    // User typed a newer baseUrl before save settled.
    draft = setDraftValue(draft, "baseUrl", "https://two.test");

    draft = clearSecretsFromDraft(draft, submitted.submittedSecrets);
    draft = clearValuesFromDraft(draft, submitted.submittedValues);

    expect(draft.secrets).toEqual({});
    expect(draft.values).toEqual({ baseUrl: "https://two.test" });
  });
});
