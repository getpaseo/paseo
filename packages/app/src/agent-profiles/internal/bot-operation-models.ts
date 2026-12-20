import type {
  AgentProfile,
  BotHandoffInput,
  BotProjectMemorySetInput,
  BotTrigger,
  BotTriggerInput,
  PaseoBotActions,
} from "@getpaseo/client";
import {
  appendRule,
  botFileParseErrorCode,
  parseBotFile,
  sopApplyInput,
  type BotImportErrorCode,
  type SopProposal,
} from "./bot-workshop";

type Listener = () => void;
type OperationStatus = "idle" | "pending" | "success" | "error";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createStore<T>(initial: T) {
  let state = initial;
  let closed = false;
  const listeners = new Set<Listener>();
  return {
    getState: () => state,
    subscribe(listener: Listener) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish(next: T | ((current: T) => T)) {
      if (closed) return;
      state = typeof next === "function" ? (next as (current: T) => T)(state) : next;
      for (const listener of listeners) listener();
    },
    close() {
      closed = true;
      listeners.clear();
    },
  };
}

export interface BotMemoryFormState {
  content: string;
  status: OperationStatus;
  error: string | null;
  errorCode: "load" | "save" | null;
  updatedAt: string | null;
  canSubmit: boolean;
  loadRevision: number;
}

export function openBotMemoryForm(input: {
  botId: string;
  projectId?: string;
  api: Pick<PaseoBotActions, "memory">;
}): {
  getState: () => BotMemoryFormState;
  subscribe: (listener: Listener) => () => void;
  close: () => void;
  setContent: (content: string) => void;
  load: () => Promise<void>;
  save: () => Promise<boolean>;
} {
  const store = createStore<BotMemoryFormState>({
    content: "",
    status: "idle",
    error: null,
    errorCode: null,
    updatedAt: null,
    canSubmit: false,
    loadRevision: 0,
  });
  const setContent = (content: string) =>
    store.publish((current) => ({
      ...current,
      content,
      canSubmit: true,
      status: "idle",
      errorCode: null,
    }));
  return {
    getState: store.getState,
    subscribe: store.subscribe,
    close: store.close,
    setContent,
    async load() {
      store.publish((current) => ({
        ...current,
        status: "pending",
        error: null,
        errorCode: null,
      }));
      try {
        const result = await input.api.memory.get(input.botId, {
          projectId: input.projectId,
        });
        if (result.error) throw new Error(result.error);
        store.publish((current) => ({
          content: result.content,
          status: "success",
          error: null,
          errorCode: null,
          updatedAt: result.updatedAt,
          canSubmit: true,
          loadRevision: current.loadRevision + 1,
        }));
      } catch (error) {
        store.publish((current) => ({
          ...current,
          status: "error",
          error: errorMessage(error),
          errorCode: "load",
        }));
      }
    },
    async save() {
      const content = store.getState().content;
      store.publish((current) => ({
        ...current,
        status: "pending",
        error: null,
        errorCode: null,
      }));
      try {
        const request: BotProjectMemorySetInput = {
          botId: input.botId,
          content,
          ...(input.projectId ? { projectId: input.projectId } : {}),
        };
        const result = await input.api.memory.set(request);
        if (result.error || !result.ok) throw new Error(result.error ?? "Save failed");
        store.publish((current) => ({
          ...current,
          status: "success",
          updatedAt: result.updatedAt,
          errorCode: null,
        }));
        return true;
      } catch (error) {
        store.publish((current) => ({
          ...current,
          status: "error",
          error: errorMessage(error),
          errorCode: "save",
        }));
        return false;
      }
    },
  };
}

export interface BotHandoffFormState {
  targetBotId: string;
  mode: "same_workspace" | "new_workspace";
  summary: string;
  prompt: string;
  artifactPathsText: string;
  status: OperationStatus;
  error: string | null;
  errorCode: "submit" | null;
  canSubmit: boolean;
}

export function openBotHandoffForm(input: {
  sourceAgentId: string;
  bots: readonly AgentProfile[];
  initialTargetBotId?: string;
  api: Pick<PaseoBotActions, "handoff">;
}): {
  getState: () => BotHandoffFormState;
  subscribe: (listener: Listener) => () => void;
  close: () => void;
  setTargetBotId: (id: string) => void;
  setMode: (mode: BotHandoffFormState["mode"]) => void;
  setSummary: (value: string) => void;
  setPrompt: (value: string) => void;
  setArtifactPathsText: (value: string) => void;
  submit: () => Promise<{ agentId: string; workspaceId: string | null } | null>;
} {
  const initialTargetBotId = input.initialTargetBotId ?? input.bots[0]?.id ?? "";
  const store = createStore<BotHandoffFormState>({
    targetBotId: initialTargetBotId,
    mode: "same_workspace",
    summary: "",
    prompt: "",
    artifactPathsText: "",
    status: "idle",
    error: null,
    errorCode: null,
    canSubmit: Boolean(initialTargetBotId),
  });
  const patch = (value: Partial<BotHandoffFormState>) =>
    store.publish((current) => ({
      ...current,
      ...value,
      status: "idle",
      error: null,
      errorCode: null,
      canSubmit: Boolean(value.targetBotId ?? current.targetBotId),
    }));
  return {
    getState: store.getState,
    subscribe: store.subscribe,
    close: store.close,
    setTargetBotId: (targetBotId) => patch({ targetBotId }),
    setMode: (mode) => patch({ mode }),
    setSummary: (summary) => patch({ summary }),
    setPrompt: (prompt) => patch({ prompt }),
    setArtifactPathsText: (artifactPathsText) => patch({ artifactPathsText }),
    async submit() {
      const state = store.getState();
      if (!state.targetBotId || state.status === "pending") return null;
      store.publish((current) => ({
        ...current,
        status: "pending",
        error: null,
        errorCode: null,
      }));
      const artifactPaths = state.artifactPathsText
        .split(/\n/)
        .map((path) => path.trim())
        .filter(Boolean);
      const request: BotHandoffInput = {
        sourceAgentId: input.sourceAgentId,
        targetBotId: state.targetBotId,
        mode: state.mode,
        ...(state.summary.trim() ? { summary: state.summary.trim() } : {}),
        ...(state.prompt.trim() ? { prompt: state.prompt.trim() } : {}),
        ...(artifactPaths.length ? { artifactPaths } : {}),
      };
      try {
        const result = await input.api.handoff(request);
        if (result.error || !result.agentId) {
          throw new Error(result.error ?? "The handoff did not create an agent");
        }
        store.publish((current) => ({ ...current, status: "success", errorCode: null }));
        return { agentId: result.agentId, workspaceId: result.workspaceId };
      } catch (error) {
        store.publish((current) => ({
          ...current,
          status: "error",
          error: errorMessage(error),
          errorCode: "submit",
        }));
        return null;
      }
    },
  };
}

export interface SaveRuleFormState {
  rule: string;
  destination: "bot" | "project";
  status: OperationStatus;
  error: string | null;
  errorCode: "save" | null;
  canSubmit: boolean;
}

export function openSaveRuleForm(input: {
  bot: AgentProfile;
  projectId?: string;
  initialRule?: string;
  api: Pick<PaseoBotActions, "memory" | "sop">;
}): {
  getState: () => SaveRuleFormState;
  subscribe: (listener: Listener) => () => void;
  close: () => void;
  setRule: (rule: string) => void;
  setDestination: (destination: SaveRuleFormState["destination"]) => void;
  save: () => Promise<boolean>;
} {
  const initialRule = input.initialRule ?? "";
  const store = createStore<SaveRuleFormState>({
    rule: initialRule,
    destination: "bot",
    status: "idle",
    error: null,
    errorCode: null,
    canSubmit: Boolean(initialRule.trim()),
  });
  return {
    getState: store.getState,
    subscribe: store.subscribe,
    close: store.close,
    setRule: (rule) =>
      store.publish((current) => ({
        ...current,
        rule,
        canSubmit: Boolean(rule.trim()),
        status: "idle",
        errorCode: null,
      })),
    setDestination: (destination) =>
      store.publish((current) => ({ ...current, destination, errorCode: null })),
    async save() {
      const state = store.getState();
      const rule = state.rule.trim();
      if (!rule || state.status === "pending") return false;
      store.publish((current) => ({
        ...current,
        status: "pending",
        error: null,
        errorCode: null,
      }));
      try {
        if (state.destination === "project") {
          const current = await input.api.memory.get(input.bot.id, {
            projectId: input.projectId,
          });
          if (current.error) throw new Error(current.error);
          const result = await input.api.memory.set({
            botId: input.bot.id,
            ...(input.projectId ? { projectId: input.projectId } : {}),
            content: appendRule(current.content, rule),
          });
          if (result.error || !result.ok) throw new Error(result.error ?? "Save failed");
        } else {
          const result = await input.api.sop.apply({
            botId: input.bot.id,
            skillInstructions: appendRule(input.bot.skillInstructions ?? "", rule),
            summary: "Saved rule from chat",
          });
          if (result.error || !result.bot) throw new Error(result.error ?? "Save failed");
        }
        store.publish((current) => ({ ...current, status: "success", errorCode: null }));
        return true;
      } catch (error) {
        store.publish((current) => ({
          ...current,
          status: "error",
          error: errorMessage(error),
          errorCode: "save",
        }));
        return false;
      }
    },
  };
}

export interface SopProposalState {
  status: OperationStatus;
  dismissed: boolean;
  error: string | null;
  errorCode: "apply" | null;
}

export function createSopProposalController(input: {
  proposal: SopProposal;
  api: Pick<PaseoBotActions, "sop">;
  onApplied?: (bot: AgentProfile) => void;
}) {
  const store = createStore<SopProposalState>({
    status: "idle",
    dismissed: false,
    error: null,
    errorCode: null,
  });
  return {
    getState: store.getState,
    subscribe: store.subscribe,
    close: store.close,
    dismiss() {
      store.publish({ status: "success", dismissed: true, error: null, errorCode: null });
    },
    async apply() {
      if (store.getState().status === "pending") return false;
      store.publish({ status: "pending", dismissed: false, error: null, errorCode: null });
      try {
        const result = await input.api.sop.apply(sopApplyInput(input.proposal));
        if (result.error || !result.bot) throw new Error(result.error ?? "Apply failed");
        input.onApplied?.(result.bot);
        store.publish({ status: "success", dismissed: false, error: null, errorCode: null });
        return true;
      } catch (error) {
        store.publish({
          status: "error",
          dismissed: false,
          error: errorMessage(error),
          errorCode: "apply",
        });
        return false;
      }
    },
  };
}

export interface TriggerFormState {
  triggers: BotTrigger[];
  editing: BotTriggerInput | null;
  status: OperationStatus;
  error: string | null;
  errorCode: "load" | "save" | "delete" | null;
}

export function openBotTriggersModel(input: {
  botId: string;
  projectId?: string;
  api: Pick<PaseoBotActions, "triggers">;
}) {
  const store = createStore<TriggerFormState>({
    triggers: [],
    editing: null,
    status: "idle",
    error: null,
    errorCode: null,
  });
  const blank = (): BotTriggerInput => ({
    botId: input.botId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    watchPath: "",
    glob: "",
    debounceMs: 1000,
    promptTemplate: "",
    enabled: true,
  });
  return {
    getState: store.getState,
    subscribe: store.subscribe,
    close: store.close,
    blank,
    startCreate() {
      store.publish((current) => ({ ...current, editing: blank(), error: null, errorCode: null }));
    },
    startEdit(trigger: BotTrigger) {
      store.publish((current) => ({
        ...current,
        editing: {
          id: trigger.id,
          botId: trigger.botId,
          ...(trigger.projectId ? { projectId: trigger.projectId } : {}),
          watchPath: trigger.watchPath,
          ...(trigger.glob ? { glob: trigger.glob } : {}),
          ...(trigger.debounceMs !== undefined ? { debounceMs: trigger.debounceMs } : {}),
          promptTemplate: trigger.promptTemplate,
          enabled: trigger.enabled,
        },
        error: null,
        errorCode: null,
      }));
    },
    cancelEdit() {
      store.publish((current) => ({ ...current, editing: null, errorCode: null }));
    },
    updateEditing(patch: Partial<BotTriggerInput>) {
      store.publish((current) => ({
        ...current,
        editing: current.editing ? { ...current.editing, ...patch } : null,
        errorCode: null,
      }));
    },
    async load() {
      store.publish((current) => ({
        ...current,
        status: "pending",
        error: null,
        errorCode: null,
      }));
      try {
        const result = await input.api.triggers.list({ botId: input.botId });
        if (result.error) throw new Error(result.error);
        store.publish((current) => ({
          ...current,
          triggers: result.triggers,
          status: "success",
          errorCode: null,
        }));
      } catch (error) {
        store.publish((current) => ({
          ...current,
          status: "error",
          error: errorMessage(error),
          errorCode: "load",
        }));
      }
    },
    async save() {
      const editing = store.getState().editing;
      if (!editing?.watchPath.trim() || !editing.promptTemplate.trim()) return false;
      store.publish((current) => ({
        ...current,
        status: "pending",
        error: null,
        errorCode: null,
      }));
      try {
        const result = await input.api.triggers.upsert({
          ...editing,
          watchPath: editing.watchPath.trim(),
          promptTemplate: editing.promptTemplate.trim(),
          ...(editing.glob?.trim() ? { glob: editing.glob.trim() } : { glob: undefined }),
        });
        if (result.error || !result.trigger) throw new Error(result.error ?? "Save failed");
        store.publish((current) => ({
          ...current,
          triggers: [
            ...current.triggers.filter((trigger) => trigger.id !== result.trigger?.id),
            result.trigger as BotTrigger,
          ],
          editing: null,
          status: "success",
          errorCode: null,
        }));
        return true;
      } catch (error) {
        store.publish((current) => ({
          ...current,
          status: "error",
          error: errorMessage(error),
          errorCode: "save",
        }));
        return false;
      }
    },
    async remove(triggerId: string) {
      store.publish((current) => ({
        ...current,
        status: "pending",
        error: null,
        errorCode: null,
      }));
      try {
        const result = await input.api.triggers.delete(triggerId);
        if (result.error || !result.deleted) throw new Error(result.error ?? "Delete failed");
        store.publish((current) => ({
          ...current,
          triggers: current.triggers.filter((trigger) => trigger.id !== triggerId),
          status: "success",
          errorCode: null,
        }));
        return true;
      } catch (error) {
        store.publish((current) => ({
          ...current,
          status: "error",
          error: errorMessage(error),
          errorCode: "delete",
        }));
        return false;
      }
    },
  };
}

export function createBotImportModel(input: {
  existingBots: readonly AgentProfile[];
  createId: () => string;
  onImport: (bot: AgentProfile) => Promise<void>;
}) {
  const store = createStore<BotImportFormState>({
    json: "",
    status: "idle",
    error: null,
    errorCode: null,
  });
  return {
    getState: store.getState,
    subscribe: store.subscribe,
    close: store.close,
    setJson(json: string) {
      store.publish({ json, status: "idle", error: null, errorCode: null });
    },
    setError(error: unknown) {
      store.publish((current) => ({
        ...current,
        status: "error",
        error: errorMessage(error),
        errorCode: "import",
      }));
    },
    setInvalidFile() {
      store.publish((current) => ({
        ...current,
        status: "error",
        error: "Choose a valid .paseo-bot.json file",
        errorCode: "invalidFile",
      }));
    },
    async importText(text = store.getState().json) {
      store.publish((current) => ({
        ...current,
        status: "pending",
        error: null,
        errorCode: null,
      }));
      try {
        const parsed = parseBotFile(text, input.existingBots, input.createId);
        await input.onImport(parsed.bot);
        store.publish({ json: "", status: "success", error: null, errorCode: null });
        return parsed;
      } catch (error) {
        store.publish((current) => ({
          ...current,
          status: "error",
          error: errorMessage(error),
          errorCode: botFileParseErrorCode(error) ?? "import",
        }));
        return null;
      }
    },
  };
}

export interface BotImportFormState {
  json: string;
  status: OperationStatus;
  error: string | null;
  errorCode: BotImportErrorCode | null;
}
